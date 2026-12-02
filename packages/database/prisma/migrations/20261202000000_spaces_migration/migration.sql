-- CreateEnum
CREATE TYPE "SpacesMigrationState" AS ENUM ('COPYING', 'VERIFIED', 'SPACES_PRIMARY', 'ROLLING_BACK', 'BLOCKED', 'RETIRED');

-- CreateTable
CREATE TABLE "spaces_migration_jobs" (
    "id" UUID NOT NULL,
    "creatorDids" TEXT[],
    "options" JSONB NOT NULL,
    "status" TEXT NOT NULL,
    "summary" JSONB,
    "error" TEXT,
    "startedAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "finishedAt" TIMESTAMP(3),

    CONSTRAINT "spaces_migration_jobs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spaces_creator_migrations" (
    "id" UUID NOT NULL,
    "creatorId" UUID NOT NULL,
    "state" "SpacesMigrationState" NOT NULL DEFAULT 'COPYING',
    "blockedReason" TEXT,
    "journalCursor" BIGINT NOT NULL DEFAULT 0,
    "lastJobId" UUID,
    "lastError" TEXT,
    "verifiedAt" TIMESTAMP(3),
    "cutoverAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spaces_creator_migrations_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spaces_migration_items" (
    "id" UUID NOT NULL,
    "migrationId" UUID NOT NULL,
    "kind" TEXT NOT NULL,
    "sourceId" UUID NOT NULL,
    "audienceSpaceId" UUID,
    "targetRkey" TEXT,
    "targetUri" TEXT,
    "targetCid" TEXT,
    "blobCid" TEXT,
    "algorithm" TEXT,
    "wrappedKey" TEXT,
    "sourceHash" TEXT,
    "writtenHash" TEXT,
    "contentHash" TEXT,
    "state" TEXT NOT NULL DEFAULT 'PENDING',
    "blockedReason" TEXT,
    "attempts" INTEGER NOT NULL DEFAULT 0,
    "lastError" TEXT,
    "writtenAt" TIMESTAMP(3),
    "verifiedAt" TIMESTAMP(3),
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "spaces_migration_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "spaces_migration_journal" (
    "id" BIGSERIAL NOT NULL,
    "creatorId" UUID NOT NULL,
    "entity" TEXT NOT NULL,
    "entityId" UUID NOT NULL,
    "op" TEXT NOT NULL,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "spaces_migration_journal_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "spaces_creator_migrations_creatorId_key" ON "spaces_creator_migrations"("creatorId");

-- CreateIndex
CREATE UNIQUE INDEX "spaces_migration_items_targetUri_key" ON "spaces_migration_items"("targetUri");

-- CreateIndex
CREATE INDEX "spaces_migration_items_migrationId_state_idx" ON "spaces_migration_items"("migrationId", "state");

-- CreateIndex
CREATE UNIQUE INDEX "spaces_migration_items_migrationId_kind_sourceId_key" ON "spaces_migration_items"("migrationId", "kind", "sourceId");

-- CreateIndex
CREATE INDEX "spaces_migration_journal_creatorId_id_idx" ON "spaces_migration_journal"("creatorId", "id");

-- AddForeignKey
ALTER TABLE "spaces_creator_migrations" ADD CONSTRAINT "spaces_creator_migrations_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creators"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spaces_migration_items" ADD CONSTRAINT "spaces_migration_items_migrationId_fkey" FOREIGN KEY ("migrationId") REFERENCES "spaces_creator_migrations"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "spaces_migration_items" ADD CONSTRAINT "spaces_migration_items_audienceSpaceId_fkey" FOREIGN KEY ("audienceSpaceId") REFERENCES "audience_spaces"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Spaces step 04: the migration journal. Every write to a migrating
-- creator's posts, post attachments and media assets leaves a marker, in
-- the same transaction, whichever code path made it. Creators with no
-- migration row (or a RETIRED one) are not journaled.
CREATE FUNCTION "spaces_migration_journal_capture"() RETURNS trigger
LANGUAGE plpgsql AS $$
DECLARE
  rec RECORD;
  creator UUID;
  entity TEXT;
  entity_id UUID;
BEGIN
  IF TG_OP = 'DELETE' THEN rec := OLD; ELSE rec := NEW; END IF;
  IF TG_TABLE_NAME = 'posts' THEN
    entity := 'post'; entity_id := rec."id"; creator := rec."creatorId";
  ELSIF TG_TABLE_NAME = 'media_assets' THEN
    entity := 'media_asset'; entity_id := rec."id"; creator := rec."creatorId";
  ELSE
    -- post_media: journal the post, whose attachments changed.
    entity := 'post_media'; entity_id := rec."postId";
    SELECT p."creatorId" INTO creator FROM "posts" p WHERE p."id" = rec."postId";
  END IF;
  IF creator IS NOT NULL AND EXISTS (
    SELECT 1 FROM "spaces_creator_migrations" m
    WHERE m."creatorId" = creator AND m."state" <> 'RETIRED'
  ) THEN
    INSERT INTO "spaces_migration_journal" ("creatorId", "entity", "entityId", "op")
    VALUES (creator, entity, entity_id, TG_OP);
  END IF;
  RETURN NULL;
END;
$$;

CREATE TRIGGER "posts_spaces_migration_journal"
  AFTER INSERT OR UPDATE OR DELETE ON "posts"
  FOR EACH ROW EXECUTE FUNCTION "spaces_migration_journal_capture"();

CREATE TRIGGER "post_media_spaces_migration_journal"
  AFTER INSERT OR UPDATE OR DELETE ON "post_media"
  FOR EACH ROW EXECUTE FUNCTION "spaces_migration_journal_capture"();

CREATE TRIGGER "media_assets_spaces_migration_journal"
  AFTER INSERT OR UPDATE OR DELETE ON "media_assets"
  FOR EACH ROW EXECUTE FUNCTION "spaces_migration_journal_capture"();
