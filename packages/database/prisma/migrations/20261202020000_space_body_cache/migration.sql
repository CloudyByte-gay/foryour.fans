-- AlterTable
ALTER TABLE "posts" ADD COLUMN     "spaceBodyCache" JSONB;

-- AlterTable
ALTER TABLE "spaces_migration_items" ADD COLUMN     "encryptedBody" JSONB;

