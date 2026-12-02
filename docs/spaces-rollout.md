# Spaces rollout (step 06)

**Status (2026-12-02): step 06 closed out as far as it can go without a
production GO.** Every project-side item is built, tested and documented
(06a–06f plus the key vault). Production is still **DEFER**. No production
config was changed, no real account or content was touched, and nothing
real was deleted. See [Close-out](#close-out) for what's done, what's
blocked and on whom.

The [step 06 prompt](../prompts/spaces/06-rollout.md) allows production
changes only with explicit authorization *and* a current production GO with
every gate met. This is a proof of concept with no real users, and the
gates below are open.

## Upstream revalidation (2026-12-02)

| Item | Pinned | Latest on npm | Note |
|---|---|---|---|
| `@atproto/lex-space` | 0.1.0 | 0.1.0 | |
| `@atproto/lex` | 0.8.0 | 0.8.0 | |
| `@atproto/pds` (reference host) | 0.6.1 | 0.6.1 | |
| `@atproto/oauth-client-node` | ^0.5.4 | 0.5.22 | Range already admits latest |

- Spaces moved to public beta on 2026-12-01. No upstream security review or
  audit has been published; the alpha post's "not undergone careful security
  review" warning has not been withdrawn. Readiness gap 1 stays open.
- [bluesky-social/atproto#5491](https://github.com/bluesky-social/atproto/issues/5491)
  is still open: proposal 0016 describes repo-host `registerNotify`
  subscriptions the API doesn't expose. This bears on gap 5 (sync freshness
  for other apps' writes).
- `checkAccess`, `memberspace.*` and `com.atproto.space.*` are not described as
  frozen. Recheck before any GO.

## Launch blockers independent of Spaces

Production cannot run this app at all yet. `config/env.ts` refuses
`NODE_ENV=production` with `PAYMENT_PROVIDER=fake` or `PAYOUT_PROVIDER=fake`,
and no real processor exists. Age verification and KYC vendors are also
unselected ([final architecture](./final-architecture.md)). These come before
any Spaces rollout.

## Decisions the owner must record before a GO

Step 06 says not to invent these. Each is open.

| Decision | Value |
|---|---|
| Operator (runs `migrate:spaces`, watches dashboards) | _open_ |
| Recovery owner (rollback, key escrow access) | _open_ |
| Initial cohort (DIDs, with written creator opt-in) | _open_ |
| PDS host(s) and their adult-content policy, or self-host decision | _open_ (readiness gap 2) |
| Load thresholds (`checkAccess`, credential mints, read path) | _open_. Measured: about 800 checks/s per process; the per-IP limit is 6000/min per PDS ([load report](./spaces-load.md)) |
| Alert thresholds | _open_ |
| Stop thresholds (halt expansion, start rollback) | _open_ |
| Soak duration and widening criteria | _open_ |
| Retention window for snapshots and legacy copies | _open_ |
| Backup and key-recovery evidence (restore rehearsed with keys) | Rehearsed on synthetic data (06d); production backup and wrap-secret escrow _open_ |
| Recovery point for space content | Equals backup frequency **unless the creator set up a key vault** (built; see [creator key recovery](./creator-key-recovery.md)). _Open_: whether to require a vault before a creator's first space post |

## Readiness gaps at a glance

See [Gap status at close](#gap-status-at-close) below.

## Prepared in step 06

- **06a: config decoupling.** `ATPROTO_SPACES_CONTENT_ENABLED` needs
  `CREATOR_OWNED_PDS_ENABLED` and `CONTENT_KEY_WRAP_SECRET`, not the public-repo
  PoC flag. The Spaces repository never writes gated content to a public
  repo, whatever that flag says.
- **06b: no-write inventory.** `pnpm --filter @foryour-fans/api inventory:spaces`
  (`node dist/scripts/inventorySpaces.js`). It runs the `migrate:spaces` dry-run
  plan in a READ ONLY Postgres transaction, with stub dependencies that throw
  on any space, OAuth, storage or key access. It reads only `DATABASE_URL`, so
  it works where Spaces is off and `loadEnv()` would refuse. It prints counts
  and DIDs only.

  ```sh
  node apps/api/dist/scripts/inventorySpaces.js \
    [--creators did:plc:a,did:plc:b] [--cohort did:plc:a] [--hosts pds.example.com]
  ```

  Without `--creators` it covers every creator with a live gated post. The
  output shows, per creator, legacy, PoC and in-space posts, legacy media count
  and bytes, what would be created, and why items would be held back
  (`media-too-large`, `media-shared-across-audiences`, and so on).

### Dry-run evidence so far

- Synthetic only. Against the local development database, with
  `NODE_ENV=production`, the inventory exited 0 and reported 2 creators,
  0 eligible and 0 legacy gated posts. Unit tests cover the plan, eligibility,
  held-back media and the read-only transaction (`spacesMigration.test.ts`,
  "rollout inventory").
- **Not run against production.** That is an operator action against real
  data. It is read-only, but it should still be run by the recorded operator
  once one is named, with the output kept with this file.

## Production config at GO (not applied)

The only code change a GO needs is removing the `ATPROTO_SPACES_ENABLED`
production refine in `apps/api/src/config/env.ts`, in a PR of its own that
links the GO decision. Keep the refine that refuses
`CREATOR_OWNED_GATED_CONTENT_ENABLED` in production: the public-repo PoC stays
off. Then:

```sh
ATPROTO_SPACES_ENABLED=true
ATPROTO_SPACES_CONTENT_ENABLED=true
CREATOR_OWNED_PDS_ENABLED=true
CREATOR_OWNED_GATED_CONTENT_ENABLED=false
CONTENT_KEY_WRAP_SECRET=<production secret, escrowed with the recovery owner>
ATPROTO_SPACES_MANAGING_APP=<production did#serviceId>
ATPROTO_SPACES_ALLOWED_CLIENT_IDS=<production client-metadata URL>
ATPROTO_SPACES_SUPPORTED_HOSTS=<host(s) from the decision table>
ATPROTO_SPACES_CREATOR_DIDS=<initial cohort from the decision table>
```

The global flag permits routing only. Each creator still needs consent,
copy, verify and a fenced cutover per [the canary runbook](./spaces-canary-runbook.md),
and creators outside the cohort stay on their recorded backend. Any stop
threshold means halting expansion and running the rehearsed rollback
(`migrate:spaces --rollback`). Never use a public fallback or a flag-only
rollback.

## Not in scope until separately authorized

- Executing any of the above in production.
- Legacy cleanup: deleting verified redundant source bodies and objects,
  snapshots, obsolete flags and code. That needs its own authorization after
  the retention window and recovery criteria are met.
- Marking migration complete. That needs portable bodies and all media
  (including video over 5 MB), private views rebuilt without legacy sources,
  and proven recovery.

## Close-out

### Built in step 06 (all disabled unless `ATPROTO_SPACES_CONTENT_ENABLED`, which production refuses)

| PR | What |
|---|---|
| #56 (06a) | Spaces content decoupled from the public-repo gated PoC (gap 9) |
| #57 (06b) | Read-only rollout inventory; this record |
| #59 (06c) | Space lifecycle: SpaceDeleted, SpaceNotFound, policy drift, orphans; `spaces:lifecycle` CLI |
| #60 (06d) | Recovery rehearsals; `--restore-media` |
| #61 (06e) | DID-document cache for `checkAccess` (a bug: every check went to PLC); `checkAccess` load |
| #62–#64 | Creator key vault (option B): keys in the creator's own account; set-up, sync, restore, web card |
| 06f | Health gauges and alerts; key-grant load; retirement (`migrate:spaces --retire`); large-media design; revocation and sync findings |

### Gap status at close

| # | Gap | Status | Blocked on |
|---|---|---|---|
| 1 | Independent security review | Open | **Owner**: commission or wait for upstream |
| 2 | Host adult-content policy | Open | **Owner**: choose a host, or self-host |
| 3 | Second PDS / third-party beta host | Open | **Owner**: host choice. A local second instance alone wouldn't satisfy it |
| 4 | Push revocation | **Upstream-blocked** | atproto: managedspace has no revoke path for the managing app |
| 5 | Sync freshness for other apps' writes | Low impact; upstream #5491 | atproto |
| 6 | Load | `checkAccess` and key grants measured; mint latency on a real host open | A real host (gap 2/3) |
| 7 | Video over 5 MB | Designed ([large media](./spaces-large-media.md)), not built | Owner: is video portability wanted? |
| 8 | Recovery rehearsals | Restore and rebuild done; the vault closes the recovery-point gap; PDS-to-PDS move open | Gap 3 |
| 9 | Config coupling | **Closed** (06a) | — |
| 10 | Lifecycle | **Closed in code** (06c, 06f retirement + alerts) | — |
| 11 | Payments, payouts, age verification, KYC | Open | **Owner**: vendors |

### What a GO would still take, in order

1. Close gaps 1, 2 and 11, and record the decision table above.
2. Run `inventory:spaces` against production (read-only) and keep the output
   here.
3. One PR removing the production refusal of `ATPROTO_SPACES_ENABLED`,
   linked to the GO.
4. Canary per [the runbook](./spaces-canary-runbook.md), with the alerts
   wired:
   - consent;
   - key vault set-up (recommended before the first space post);
   - copy, verify, cutover;
   - watch, then widen.
5. After the agreed window, run `migrate:spaces --retire --retention-days N`
   per creator (separately authorized).
