# Spaces migration rehearsal (step 04)

Status (2026-12-02): **04a, 04b and 04c built and rehearsed on synthetic
data only, on one reference PDS.** Backup restore, rebuild without legacy
bodies or S3, and a second PDS are still owed (see the end). Everything here is disabled by
default and refused in production (`ATPROTO_SPACES_CONTENT_ENABLED`).
No real account or content has been migrated.

Built under the owner's gate waiver, which was extended to step 04 with the
same conditions as steps 02–03:

- disabled by default;
- refused in production;
- no live account or content migration, and no destructive cleanup.

See the [production readiness waiver](./spaces-production-readiness.md#waiver-for-step-02-2026-12-01).

| Piece | PR | What |
|---|---|---|
| 04a | #47 | Shared Redis lock for OAuth token refreshes. The API, sync worker and migration job restore the same creator sessions, and refresh tokens are single-use. |
| 04b | #48 | `migrate:spaces`: inventory, plan, provision, copy, remove, verify. Per-creator state, per-item progress, a trigger-written journal. |
| 04c | #49 | Fenced cutover, rollback before and after cutover, routing by persisted state, the fence's 503. |

## What the job does (04b)

`SpacesMigrator` (packages/content/src/spacesMigration.ts) runs these stages
for each named creator, every run. It never changes what fans are served:
until cutover, the legacy rows stay authoritative.

| Stage | What happens | Writes |
|---|---|---|
| Inventory | Classifies every post into one of five classes (below). | none |
| Plan | One item per legacy post and per attached media asset, holding a hash of the source's canonical fields. New or changed sources → PENDING. Sources that are gone → REMOVE_PENDING. Media that can't go into a space → BLOCKED, along with every post using it. | items |
| Provision | Finds or creates the audience space for each item, using the same `ensureAudienceSpace` as publishing. Picks the item's rkey. | PDS space, `audience_spaces` |
| Copy | Media first, then posts. The content key is generated and stored (wrapped) on the item **before** the first PDS write. A retry overwrites the same record. Each post is re-read after its write: deleted meanwhile → the copy is removed (deletion wins); edited meanwhile → stays PENDING. | PDS records/blobs, items |
| Remove | Deletes copies whose source is gone, posts before media. | PDS deletes |
| Verify | Takes a verified snapshot of each space and checks every copy (below). | items |

The five post classes:

- legacy gated: Postgres-authoritative, and the content to migrate;
- already in a space (step 03);
- gated in the public repo (the creator-owned PoC);
- public;
- deleted.

Verification checks, for every copy:

- the record is present, with the CID we wrote;
- its key ref, audience, `createdAt` and attachment list (URIs and CIDs, in order) match;
- the body decrypts with the item's key to the current source text (SHA-256);
- for media, the blob fetched through `getBlob` decrypts to the source bytes;
- the space policy names our managing app.

Records in a space that no item, Post or MediaAsset accounts for are counted
as **unexpected** and block VERIFIED. They are never deleted.

Nothing in 04b points a Post or MediaAsset row at a copy, creates a
`ContentKey`, or deletes source data. The sync worker treats staged copies as
pending instead of rebuilding rows from them.

### State

| Table | Holds |
|---|---|
| `spaces_migration_jobs` | One row per `--execute` run: durable job ID, cohort, options, sanitized summary. |
| `spaces_creator_migrations` | One per creator. `state` is COPYING, VERIFIED or BLOCKED (04b); SPACES_PRIMARY, ROLLING_BACK and RETIRED are for 04c. Also the journal cursor. |
| `spaces_migration_items` | Per source object: target space, rkey, URI and CID, blob CID, wrapped key, source/written/content hashes, state, attempts, last error. |
| `spaces_migration_journal` | Written by a trigger on `posts`, `post_media` and `media_assets` for creators with a non-RETIRED migration. Every write path is caught, in the same transaction. |

A run reads the journal's high-water mark **before** planning, reconciles
against the current source, then advances the cursor to that mark. Writes
that land after the mark are picked up by the next run. Each run re-plans
from current source state rather than replaying the journal. The journal is
the record of what changed (the run reports its count) and is what 04c's
cutover fence drains.

### Failure handling

| Situation | Behaviour |
|---|---|
| Crash or kill at any point | Rerun. Items carry their own progress; rkeys and keys are reused, so no duplicates. |
| PDS write error | The item's `attempts` goes up. At `maxAttempts` (5) it is FAILED until `--retry-failed`, or until its source changes. |
| Rate limit (429 / RateLimitExceeded) | The creator's pass stops. No attempts are spent and nothing is marked failed. |
| OAuth session missing, expired or revoked | Nothing is done for that creator (no migration row is created). The error is recorded if a row exists. |
| Source edited or deleted between runs | The plan marks it for rewrite or removal. |
| Source edited or deleted during its own write | It stays PENDING, or its copy is removed in the same pass. |
| Audience changed (subscribers ↔ tier) | The old copy is deleted, and the item restarts in the new space with a new key. |
| Copy deleted or corrupted elsewhere | Caught at verify: `missing` / `cid-mismatch` / `decrypt-failed` / `*-hash`. The item goes back to PENDING and is rewritten. |
| Deleting a copy that is already gone | Succeeds (the PDS accepts it; checked live). |
| Unexpected records in a space | Reported, never deleted. Blocks VERIFIED. |
| Network error while verifying | The pass stops and nothing changes. Only real mismatches reset items. |

### What is not migrated yet

- **Gated posts in the public repo (creator-owned PoC).** Counted
  (`poc-public-repo`), not copied. Their ciphertext is already on the public
  network, and no migration can recall that.
- **Media over 5 MB** (`media-too-large`), so most video. The
  `fans.foryour.media` blob limit hasn't changed; see step 03b.
- **An asset attached to posts in different audiences**
  (`media-shared-across-audiences`). A media record lives in one space.
- **Derivatives.** None exist (the media processor is a passthrough), so
  there are none to copy.
- Creators with any BLOCKED item stay BLOCKED and can't reach VERIFIED.

## Cutover and rollback (04c)

### Routing follows persisted state

`spacesRoutingFor` (packages/content/src/spacesRouting.ts) reads the
creator's migration row:

| Migration state | New gated posts go to |
|---|---|
| none (LEGACY) | a space if the creator is in the cohort on a supported host (step 03), otherwise private Postgres |
| COPYING, VERIFIED, BLOCKED, CUTTING_OVER, ROLLING_BACK | private Postgres, where the journal and the next copy pass see them |
| SPACES_PRIMARY | the creator's audience space |

A creator not routed to a space now keeps gated posts **private**. Before
04c, the Spaces repository sent them down the creator-owned public-repo
gated path, publishing ciphertext publicly. That fallback is gone.

### The fence

The journal trigger also fences. While a creator's migration is
CUTTING_OVER or ROLLING_BACK:

- Any insert, update or delete on their posts, attachments or media assets
  fails in the database (`spaces-migration-fence`), whichever code path
  made it. The API answers **503 with `Retry-After: 30`**.
- The cutover/rollback transaction passes with a transaction-local setting
  (`SET LOCAL foryour.spaces_migration_bypass`), and its own writes are not
  journaled.
- Writers hold a per-creator advisory lock (shared) from the trigger's state
  check to commit. The job takes it exclusively once, right after raising
  the fence, so writes that passed the check before the fence went up finish
  first and are in the journal the drain reads.

A Spaces-path write that wrote its PDS record before hitting the fence
leaves an orphaned record, which verification reports as unexpected.

### Cutover (`--cutover --execute`)

Only for a VERIFIED creator:

1. **Fence** (VERIFIED → CUTTING_OVER), then wait out in-flight writers.
2. **Drain:** one more full copy pass. Anything short of VERIFIED lifts the
   fence (back to COPYING or BLOCKED) and aborts. No rows change.
3. **Switch**, in one transaction:
   - Re-check each post's source hash.
   - Keep the fields cutover overwrites as a rollback snapshot (`spaces_migration_snapshots`, with the same plaintext the row held).
   - Create each post's and media asset's `ContentKey` from its item (same wrapped key that encrypted the copy).
   - Point the row at the copy: text cleared, `isAuthoritative` false, `accessPolicyUri` set to the space. Asset space pointers are set the same way.
   - Set SPACES_PRIMARY with the journal checkpoint.

   Any failure rolls the whole transaction back and lifts the fence.

After cutover the sync worker confirms the copies (their rows exist). The
copy job leaves a cut-over creator alone.

### Rollback (`--rollback --execute`)

**Before cutover** (COPYING, VERIFIED, BLOCKED): the legacy rows were never
touched. Rollback deletes the staged copies from the spaces (posts first),
then drops the migration. The creator is LEGACY again.

**After cutover** (SPACES_PRIMARY):

1. **Fence** (→ ROLLING_BACK), then wait out in-flight writers.
2. **Plan:** read a verified snapshot of every space the creator has. Every
   live gated post held in a space comes back, including posts created or
   edited after cutover and step 03 posts. Each body is decrypted from its
   record with its key.
   - A post **unchanged since cutover** whose record can't be read may use its snapshot.
   - Media must still be in object storage, with bytes matching the decrypted blob (or, if unchanged since the copy, the copy's verified hash).
   - Deleted posts stay deleted.
3. **Refuse**, lifting the fence and changing nothing, if anything would be
   lost or misrouted:
   - `record-missing` / `undecryptable` / `space-unreadable` / `no-key`: a post whose newest content can't be read;
   - `audience`: a post whose space doesn't match its audience;
   - `object-missing` / `bytes-differ`: media.
4. **Restore**, in one transaction:
   - rows back to private legacy (body, `isAuthoritative` true, pointers from the snapshot or null);
   - post and media keys dropped, snapshots dropped;
   - state → COPYING (journal cursor at the head).
5. **Clean up:** delete the space records of content that was never a
   migration item (created or re-written after cutover). Failures are
   counted in `orphansLeft`, and verification later reports them as
   unexpected.

The copy job then re-copies and re-verifies from the restored rows. A
global flag flip is never a rollback: with the flag off, cut-over posts
would be served from rows with no body.

`--rollback` without `--execute` runs every check with no fence and no
writes, and reports `ready` or the problems.

## Commands

```sh
pnpm --filter @foryour-fans/api build
# Dry run (default): no writes anywhere, not even a job row.
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a,did:plc:b
# Execute: prints the job id; rerun any time to resume or reconcile.
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --execute
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --execute --retry-failed
# Cutover / rollback: readiness checks only, unless --execute.
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --cutover
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --cutover --execute
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --rollback
node apps/api/dist/scripts/migrateToSpaces.js --creators did:plc:a --rollback --execute
```

Creators must be named explicitly, and each must be in
`ATPROTO_SPACES_CREATOR_DIDS` with a PDS host in
`ATPROTO_SPACES_SUPPORTED_HOSTS`. Output is JSON on stdout (logs go to
stderr): counts and IDs only, never bodies, hashes or subscriber identities.
Exit codes:

- 0: OK;
- 1: refused, or a fatal error;
- 2: a creator's pass stopped with an error.

### Sanitized report (shape, from the rehearsal)

```json
{
  "mode": "execute",
  "jobId": "…",
  "reports": [{
    "did": "did:plc:…",
    "state": "VERIFIED",
    "posts": { "legacy": 3, "in-space": 0, "poc-public-repo": 0, "public": 0, "deleted": 0 },
    "legacyMedia": { "count": 1, "bytes": 2048 },
    "plan": { "create": 4, "rewrite": 0, "unchanged": 0, "remove": 0, "blocked": {} },
    "spacesToProvision": 2,
    "journalEntries": 0,
    "written": 4, "removed": 0, "failed": 0,
    "verified": 4, "verifyMismatches": 0, "unexpectedRecords": 0
  }]
}
```

## Rehearsal evidence (2026-12-02)

**Live:** a reference PDS 0.6.1 via `@atproto/dev-env` 0.7.29.
`pnpm --filter @foryour-fans/api test:spaces-live` passes 19/19, including
five migration checks:

1. **Dry run, then full migration.** Synthetic data: a subscribers text
   post, a tier post and a post with a 2 KB image.
   - The dry run created no space, no migration row and no job.
   - The execute run wrote 4 items and verified 4 against the PDS, landing in the right spaces (subscribers and tier).
   - The real `getBlob` returned ciphertext that decrypted to the original bytes.
   - The entitled fan's client synced the staged copy.
   - The legacy rows were unchanged, and a rerun wrote 0.
2. **Edit, delete and outside delete in one pass.**
   - That pass rewrote the edit, removed the deleted post's copy from the PDS, and caught the outside-deleted copy at verification (`missing`).
   - The next pass rewrote it and verified.
3. **Removing a copy that is already gone** succeeded with no attempt spent.
4. **Cutover:**
   - The dry run reported ready.
   - The cutover pointed the row at its copy.
   - The entitled fan's client synced the record from the space, and the cut-over `ContentKey` decrypted it to the original body.
5. **Rollback after cutover:**
   - A post was written into the space through the real write path after cutover.
   - The dry run reported ready.
   - The rollback restored that post and the migrated and step 03 posts as private legacy rows, and deleted the post-cutover record from the PDS.
   - The copy job then re-copied and re-verified with no unexpected records.

   One run also showed a failed restore transaction (a test bug: an invalid job id) aborting cleanly. The fence lifted and nothing changed.

The whole live suite takes about 3.4 s of test time on a laptop.
That's a single PDS, not the two the staging plan requires.

**Unit, against Postgres with a fake space store:** 17 copy-job tests
(`packages/content/src/spacesMigration.test.ts`) and 11 cutover/rollback
tests (`packages/content/src/spacesCutover.test.ts`), plus an API test of the
fence's 503 (`apps/api/test/spacesFence.test.ts`).

The cutover/rollback tests cover:

- the fence refusing writes in the database, the bypass, and other creators unaffected;
- routing across states;
- cutover refused unless VERIFIED, and its dry run;
- cutover switching rows, keys, media and snapshots, then handing off to the sync worker;
- cutover aborting (rows untouched, writes resume) when the drain doesn't verify;
- pre-cutover rollback;
- post-cutover rollback of edits, new posts, media and deletes, then re-verify;
- the snapshot fallback;
- refusals for a lost change, missing media and an audience mismatch.

The copy-job tests cover:

- the dry run writing nothing;
- copying text, tier and media posts with the legacy rows unchanged;
- idempotent rerun;
- an interrupted copy resuming into the same records with the same key, then FAILED at `maxAttempts` and `--retry-failed`;
- a rate limit spending no attempts;
- OAuth unavailable changing nothing;
- an edit after the copy, and during the copy;
- a delete during the write (deletion wins), and after the copy;
- a post made public;
- an audience change moving the copy;
- blocked media (too large, shared across audiences);
- unexpected records;
- corrupted blobs and outside deletes caught at verify;
- step 03 / PoC posts left alone;
- the journal trigger (insert/update/delete on all three tables, only for migrating creators);
- the sync worker not rebuilding rows from staged copies.

## Still to do in step 04

- **Rehearsal still owed:**
  - a backup restore with keys (DB dump + object storage + wrap secret → a fresh instance serves the migrated content);
  - rebuilding from Spaces with legacy bodies and S3 removed;
  - a second PDS.
- **Retirement (runbook step 8)** is not built: deleting retained snapshots and
  legacy objects after the rollback window. It needs explicit cleanup
  authorization.
- Copying PoC public-repo posts and >5 MB media, if they're wanted.
- **Product side (step 05):**
  - clients must read cut-over posts from the space with the key grant (the API serves them with an empty body today);
  - creator consent;
  - migration status in the UI.
