-- CreateTable
CREATE TABLE "space_repo_syncs" (
    "id" UUID NOT NULL,
    "audienceSpaceId" UUID NOT NULL,
    "repoDid" TEXT NOT NULL,
    "rev" TEXT,
    "state" BYTEA,
    "lastPullType" TEXT,
    "syncedAt" TIMESTAMP(3),
    "lastAttemptAt" TIMESTAMP(3),
    "lastError" TEXT,
    "consecutiveFailures" INTEGER NOT NULL DEFAULT 0,
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "space_repo_syncs_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "space_record_copies" (
    "id" UUID NOT NULL,
    "repoSyncId" UUID NOT NULL,
    "collection" TEXT NOT NULL,
    "rkey" TEXT NOT NULL,
    "uri" TEXT NOT NULL,
    "cid" TEXT,
    "observedAt" TIMESTAMP(3) NOT NULL,
    "appliedAt" TIMESTAMP(3),
    "skipReason" TEXT,
    "pending" JSONB,

    CONSTRAINT "space_record_copies_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "space_repo_syncs_audienceSpaceId_repoDid_key" ON "space_repo_syncs"("audienceSpaceId", "repoDid");

-- CreateIndex
CREATE UNIQUE INDEX "space_record_copies_uri_key" ON "space_record_copies"("uri");

-- CreateIndex
CREATE INDEX "space_record_copies_repoSyncId_appliedAt_idx" ON "space_record_copies"("repoSyncId", "appliedAt");

-- CreateIndex
CREATE UNIQUE INDEX "space_record_copies_repoSyncId_collection_rkey_key" ON "space_record_copies"("repoSyncId", "collection", "rkey");

-- AddForeignKey
ALTER TABLE "space_repo_syncs" ADD CONSTRAINT "space_repo_syncs_audienceSpaceId_fkey" FOREIGN KEY ("audienceSpaceId") REFERENCES "audience_spaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "space_record_copies" ADD CONSTRAINT "space_record_copies_repoSyncId_fkey" FOREIGN KEY ("repoSyncId") REFERENCES "space_repo_syncs"("id") ON DELETE CASCADE ON UPDATE CASCADE;
