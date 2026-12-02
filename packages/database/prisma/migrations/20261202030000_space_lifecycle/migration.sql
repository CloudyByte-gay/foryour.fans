-- Spaces step 06c: audience space lifecycle (docs/spaces-implementation.md).
-- DELETED: the authority deleted the space (confirmed SpaceDeleted); our
-- copy was dropped. Like RETIRED it frees the audience slot (the partial
-- unique indexes only cover ACTIVE) and checkAccess denies it.
ALTER TYPE "AudienceSpaceStatus" ADD VALUE 'DELETED';

-- The last lifecycle check and any open issue: "deleted" (awaiting
-- confirmation), "not-found", "policy-drift" or "policy-type".
ALTER TABLE "audience_spaces"
  ADD COLUMN "lifecycleIssue" TEXT,
  ADD COLUMN "lifecycleIssueSince" TIMESTAMP(3),
  ADD COLUMN "lifecycleCheckedAt" TIMESTAMP(3);
