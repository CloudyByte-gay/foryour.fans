# Spaces recovery rehearsal (step 06d)

Status (2026-12-02): **two of the three recovery rehearsals in readiness gap 8
are done, on synthetic data**:
- backup restore with keys;
- rebuild without legacy sources.

Moving an account between PDS hosts is still owed (it needs a second PDS,
gap 3). Nothing here touched production.

## What a recovery needs

| Asset | Where it lives | Recoverable from |
|---|---|---|
| Space post and media records (ciphertext) | Creator's PDS, in the audience space | The PDS: we never hold the only copy |
| Content keys (`ContentKey.wrappedKey`) | **Only Postgres** | A database backup, or the creator's passphrase export (`docs/creator-key-recovery.md`, PR #39; no import path yet) |
| `CONTENT_KEY_WRAP_SECRET` | Deployment secret | Escrow. Without it, a database backup decrypts nothing |
| Body cache (`Post.spaceBodyCache`) | Postgres | Rebuilt from the space by a full sync |
| Media plaintext | App object storage | Rebuilt from the space by `spaces:lifecycle --restore-media` |

## Results

### 1. Backup restore with keys

`packages/content/src/backupRestore.rehearsal.test.ts` is opt-in, since it
needs Docker.

```sh
SPACES_RESTORE_REHEARSAL_PG_CONTAINER=foryour-fans-postgres-1 \
  pnpm --filter @foryour-fans/content exec vitest run src/backupRestore.rehearsal.test.ts
```

The rehearsal steps:
1. write two space posts, one with an image, and sync;
2. take a real `pg_dump -Fc`;
3. write a third post;
4. `pg_restore` into a fresh database;
5. point a new instance at the restored database.

Result (2026-12-02, passed):
- **With the wrap secret**, both pre-backup bodies decrypt, served through
  `SpacePostBodies` exactly as the API serves them.
- **With a different secret**, every body is `bodyUnavailable`. The dump on
  its own discloses nothing and restores nothing.
- **Media:** the restored instance began with empty object storage.
  `SpaceMediaRestorer` refilled it from the space byte for byte.
- **The post written after the backup is lost to us.** Its record is in the
  space, but its key existed only in Postgres. A full re-sync finds the record
  and skips it (`no-content-key`). It stays in the creator's account as
  ciphertext nobody can read, including us.

**The recovery point for space content is the last database backup, unless
the creator has a key vault.** This was the main finding. The key vault
(docs/creator-key-recovery.md, built afterwards) closes it: the same
rehearsal, with a vault, recovers the post written after the backup.
Before the vault: Ways to narrow it, none of them built:
- back up `content_keys` more often than the rest of the database (it is
  small and append-mostly);
- write the key export (PR #39) into the creator's own `keyVault` space as
  posts are written (designed in `creator-key-recovery`), plus an import path;
- or accept it, and set backup frequency to the recovery point the owner
  will tolerate. This belongs in the decisions in `docs/spaces-rollout.md`.

### 2. Rebuild without legacy sources

`packages/content/src/recoveryRehearsal.test.ts` runs in the normal suite:
- **Bodies:** every post's body cache is wiped, and every post reads as
  unavailable. One full sync pass rebuilds all of them from the space.
- **Media:** object storage is wiped. `--restore-media` refills it from the
  space after a dry run that writes nothing. It is idempotent: a second run
  reports everything `present`.
- **Refusals:** an asset whose key is gone (`no-key`) or whose blob doesn't
  decrypt (`decrypt-failed`) is reported and never written. Decrypted bytes
  must also match the asset's recorded size.
- **Live:** the same restore passes against the real reference PDS 0.6.1
  (`spaces-pds.live.ts`, 23/23), through the real snapshot pull and
  `getBlob`.

Lost post rows are rebuilt by a full sync when the key is still held. That
was already covered in step 03c (`spaceSync.test.ts`).

### 3. Moving an account between PDS hosts: not done

This needs a second PDS instance (gap 3). The open questions are recorded
for when it exists:
- Do spaces move with an account at all?
- What does `getSpace` answer on the new host? (Step 06c showed
  `SpaceNotFound` for a deleted space; a missing one probably looks the same.)
- Does our `managingApp` policy survive the move?

## Operator commands

```sh
# Put space media back where the object is missing (dry run without --execute).
pnpm --filter @foryour-fans/api spaces:lifecycle --creators did:plc:... --restore-media [--execute]

# Rebuild post rows and body caches from the spaces.
pnpm --filter @foryour-fans/api start:space-sync --once --full
```

Both need `ATPROTO_SPACES_CONTENT_ENABLED`, which production refuses.
