-- AlterEnum
ALTER TYPE "SpacesMigrationState" ADD VALUE 'CUTTING_OVER';

-- AlterTable
ALTER TABLE "spaces_creator_migrations" ADD COLUMN     "cutoverJournalId" BIGINT;

-- CreateTable
CREATE TABLE "spaces_migration_snapshots" (
    "id" UUID NOT NULL,
    "migrationId" UUID NOT NULL,
    "postId" UUID NOT NULL,
    "fields" JSONB NOT NULL,
    "takenAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spaces_migration_snapshots_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "spaces_migration_snapshots_postId_key" ON "spaces_migration_snapshots"("postId");

-- CreateIndex
CREATE INDEX "spaces_migration_snapshots_migrationId_idx" ON "spaces_migration_snapshots"("migrationId");

-- AddForeignKey
ALTER TABLE "spaces_migration_snapshots" ADD CONSTRAINT "spaces_migration_snapshots_migrationId_fkey" FOREIGN KEY ("migrationId") REFERENCES "spaces_creator_migrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;


-- Spaces step 04c: the journal trigger also fences. While a creator's
-- migration is CUTTING_OVER or ROLLING_BACK, writes to their posts,
-- attachments and media fail here, whichever code path made them. The
-- cutover/rollback transaction itself passes by setting
-- `foryour.spaces_migration_bypass` (SET LOCAL), and its writes are not
-- journaled. Writers hold a shared advisory lock per creator from the state
-- check to commit; the fencing job takes it exclusively once, after raising
-- the fence, so writes already past the check finish (journaled) first.
CREATE OR REPLACE FUNCTION "spaces_migration_journal_capture"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec RECORD;
  creator UUID;
  entity TEXT;
  entity_id UUID;
  st TEXT;
BEGIN
  IF current_setting('foryour.spaces_migration_bypass', true) = 'on' THEN
    RETURN NULL;
  END IF;
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'posts' THEN
    entity := 'post'; entity_id := rec."id"; creator := rec."creatorId";
  ELSIF TG_TABLE_NAME = 'media_assets' THEN
    entity := 'media_asset'; entity_id := rec."id"; creator := rec."creatorId";
  ELSE
    entity := 'post_media'; entity_id := rec."postId";
    SELECT p."creatorId" INTO creator FROM "posts" p WHERE p."id" = rec."postId";
  END IF;
  IF creator IS NULL THEN RETURN NULL; END IF;

  SELECT m."state"::text INTO st FROM "spaces_creator_migrations" m WHERE m."creatorId" = creator;
  IF st IS NULL OR st = 'RETIRED' THEN RETURN NULL; END IF;

  PERFORM pg_advisory_xact_lock_shared(hashtextextended('spaces-migration:' || creator::text, 0));
  SELECT m."state"::text INTO st FROM "spaces_creator_migrations" m WHERE m."creatorId" = creator;
  IF st IN ('CUTTING_OVER', 'ROLLING_BACK') THEN
    RAISE EXCEPTION 'spaces-migration-fence: this creator''s content is being moved; try again shortly'
      USING ERRCODE = '55000';
  END IF;
  IF st IS NULL OR st = 'RETIRED' THEN RETURN NULL; END IF;

  INSERT INTO "spaces_migration_journal" ("creatorId", "entity", "entityId", "op")
  VALUES (creator, entity, entity_id, TG_OP);
  RETURN NULL;
END;
$$;
