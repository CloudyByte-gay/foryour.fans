# Spaces canary runbook (staging only)

Written 2026-12-02 at the end of step 05. **This is a reviewable plan, not
an authorization.** Nothing here has been deployed. Production refuses every
Spaces flag (`config/env.ts`), and production readiness is **DEFER**
([readiness review](./spaces-production-readiness.md#step-05-evidence-2026-12-02)).
Step 06 (rollout) needs its own owner decision.

Read with [the implementation notes](./spaces-implementation.md) and
[the migration rehearsal report](./spaces-migration-rehearsal.md).

## Preconditions

Every item must be true before a canary creator is enabled:

- [ ] A staging environment separate from production. Its own database, Redis, object storage and `CONTENT_KEY_WRAP_SECRET`.
- [ ] The creator's PDS host has been probed live and is in `ATPROTO_SPACES_SUPPORTED_HOSTS`, and that host's policy allows this creator's content.
- [ ] The creator has agreed in writing to the canary and has read what the settings card says. It covers where posts are stored, who holds the keys, what the host sees, and that saved copies aren't recalled.
- [ ] A database backup and an object-storage snapshot were taken and test-restored, and the wrap secret is escrowed.
- [ ] One `start:space-sync` replica only.
- [ ] The operator has run every command below against synthetic data first.

## Configuration (staging canary)

```sh
NODE_ENV=development                 # production refuses all of the below
ATPROTO_SPACES_ENABLED=true
ATPROTO_SPACES_CONTENT_ENABLED=true
CREATOR_OWNED_PDS_ENABLED=true
CREATOR_OWNED_GATED_CONTENT_ENABLED=false  # public-repo PoC; not needed since step 06a
CONTENT_KEY_WRAP_SECRET=<staging secret, ≥16 chars, escrowed>
ATPROTO_SPACES_MANAGING_APP=<our did#serviceId on staging>
ATPROTO_SPACES_ALLOWED_CLIENT_IDS=<staging client-metadata URL>
ATPROTO_SPACES_SUPPORTED_HOSTS=<probed host>
ATPROTO_SPACES_CREATOR_DIDS=<1–3 consenting canary creators>
ATPROTO_SPACES_SYNC_INTERVAL_SECONDS=300
ATPROTO_SPACES_SYNC_GRACE_SECONDS=600
```

Processes:
- `start` (API), one or more replicas;
- `start:space-sync`, exactly one replica;
- `migrate:spaces`, operator-run only.

All of them share Redis for the OAuth refresh lock.

**Config coupling resolved in step 06a:** `ATPROTO_SPACES_CONTENT_ENABLED`
now needs `CREATOR_OWNED_PDS_ENABLED` and `CONTENT_KEY_WRAP_SECRET`, not
`CREATOR_OWNED_GATED_CONTENT_ENABLED`, so the public-repo gated PoC stays off
(and stays refused in production). Production still refuses
`ATPROTO_SPACES_ENABLED` until step 06 is authorized with a production GO.

## Procedure, per canary creator

1. **Consent.** The creator opens Creator settings → "Where your
   subscriber-only posts are stored" → **Give permission**. Confirm
   `GET /creators/me/spaces` reports `"permission": "granted"`.
2. **Dry run:** `node apps/api/dist/scripts/migrateToSpaces.js --creators <did>`.
   Review the counts, the `blocked` reasons and `poc-public-repo`. Writes nothing.
3. **Copy:** `… --creators <did> --execute`. Rerun until `state: VERIFIED`. On
   FAILED items, read `lastError` on the items and fix the cause, then
   `--retry-failed`. BLOCKED items (e.g. `media-too-large`) keep the creator
   off cutover. Decide per creator whether to wait for support.
4. **Cutover readiness:** `… --cutover` (dry run) must say `ready`.
5. **Cutover:** `… --cutover --execute`. The creator's writes are refused
   (503) for the length of the drain pass. Expect `outcome: cut-over`.
6. **Observe** for at least 72 hours (thresholds below).
7. **Rollback**, any time a stop threshold trips: `… --rollback` (dry run;
   must say `ready`, otherwise read `problems`), then `… --rollback --execute`.
   Never "roll back" by turning a flag off: cut-over posts would be served from
   rows with no body.

## Alert and stop thresholds

Metrics come from `GET /metrics` on the API (internal-only). The sync worker
logs one line per pass (`space sync pass finished`, with counts), and logs a
`space pull failed` warning per failed pull.

| Signal | Alert | Stop: roll the creator back |
|---|---|---|
| `spaces_post_bodies_total{outcome="unavailable"}` / all outcomes, 10 min | > 1 % | > 5 %, or any for 30 min |
| `spaces_fence_refusals_total` rising with no cutover/rollback running | any | a migration stuck in `CUTTING_OVER`/`ROLLING_BACK` for > 10 min (run the command again; it lifts the fence on failure) |
| `http_request_duration_seconds{route="/xrpc/com.atproto.managedspace.checkAccess"}` p99 | > 200 ms (budget) | > 1 s for 15 min |
| `spaces_checkaccess_decisions_total{decision="denied"}` by `reason` | unexpected reasons (`unknown-space`, `client-not-allowed`) rising | denials for a known-entitled test subscriber |
| `space_repo_syncs.consecutiveFailures` for a canary space | ≥ 3 | ≥ 12 (an hour at the default interval) |
| Migration items in `FAILED`, or `unexpectedRecords > 0` | any | n/a (blocks cutover by itself) |
| Any post body, key or space URI in logs | n/a | any: stop and scrub |

Operator queries (IDs and counts only):

```sql
SELECT state, count(*) FROM spaces_migration_items i
  JOIN spaces_creator_migrations m ON m.id = i."migrationId"
  WHERE m."creatorId" = $1 GROUP BY state;
SELECT "audienceSpaceId", "consecutiveFailures", "lastError", "syncedAt"
  FROM space_repo_syncs ORDER BY "consecutiveFailures" DESC LIMIT 20;
SELECT "creatorId", state, "cutoverAt", "lastError" FROM spaces_creator_migrations;
```

## Exit criteria for the canary

- No stop threshold tripped for 72 hours.
- A planned rollback and re-cutover done once on a canary creator, with
  `postsRestored` matching expectations and the copy job re-verifying.
- Revocation measured live: a subscription cancelled on staging stops reads
  on the web at once (each request re-checks), and stops other apps at the
  next credential mint (≤ 10 min, no push revocation yet).
- The open items in the readiness review re-checked.

## Alerts for step 06f gauges

`GET /metrics` exposes these when Spaces content is on. They are read from
the database at scrape time, so the sync worker's findings show up on the
API's endpoint. The thresholds are suggestions; the real ones are owner
decisions (docs/spaces-rollout.md).

| Alert | Expression | Why |
|---|---|---|
| Space gone or unreachable | `spaces_lifecycle_issues{issue=~"not-found\|deleted"} > 0` for 15m | A deletion needs operator confirmation on PDS 0.6.1 (`spaces:lifecycle --confirm-deleted`) |
| Policy drift | `spaces_lifecycle_issues{issue=~"policy-.*"} > 0` | `checkAccess` may no longer be consulted. Talk to the creator, then `--restore-policy` |
| Sync failing | `spaces_sync_failing > 0` for 30m | Reads still work from the body cache, but drift isn't followed |
| Vault behind | `spaces_key_vault_pending > 0` for 1h | Keys not yet in creators' vaults widen the recovery point |
