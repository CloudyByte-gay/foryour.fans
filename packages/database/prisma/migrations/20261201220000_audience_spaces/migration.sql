-- CreateEnum
CREATE TYPE "AudienceSpaceStatus" AS ENUM ('ACTIVE', 'RETIRED');

-- CreateTable
CREATE TABLE "audience_spaces" (
    "id" UUID NOT NULL,
    "creatorId" UUID NOT NULL,
    "authorityDid" TEXT NOT NULL,
    "spaceType" TEXT NOT NULL,
    "skey" TEXT NOT NULL,
    "spaceUri" TEXT NOT NULL,
    "audience" "ContentKeyAudience" NOT NULL,
    "minimumTierId" UUID,
    "managingApp" TEXT NOT NULL,
    "status" "AudienceSpaceStatus" NOT NULL DEFAULT 'ACTIVE',
    "createdAt" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updatedAt" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "audience_spaces_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "audience_spaces_spaceUri_key" ON "audience_spaces"("spaceUri");

-- CreateIndex
CREATE INDEX "audience_spaces_creatorId_idx" ON "audience_spaces"("creatorId");

-- CreateIndex
CREATE INDEX "audience_spaces_authorityDid_idx" ON "audience_spaces"("authorityDid");

-- CreateIndex
CREATE UNIQUE INDEX "audience_spaces_authorityDid_spaceType_skey_key" ON "audience_spaces"("authorityDid", "spaceType", "skey");

-- AddForeignKey
ALTER TABLE "audience_spaces" ADD CONSTRAINT "audience_spaces_creatorId_fkey" FOREIGN KEY ("creatorId") REFERENCES "creators"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audience_spaces" ADD CONSTRAINT "audience_spaces_minimumTierId_fkey" FOREIGN KEY ("minimumTierId") REFERENCES "subscription_tiers"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Hand-written: invariants Prisma cannot express.
-- TIER spaces name a minimum tier; SUBSCRIBERS spaces never do.
ALTER TABLE "audience_spaces" ADD CONSTRAINT "audience_spaces_tier_shape_check"
  CHECK (("audience" = 'TIER') = ("minimumTierId" IS NOT NULL));

-- At most one ACTIVE all-subscribers space per creator, and one ACTIVE space per minimum tier.
CREATE UNIQUE INDEX "audience_spaces_active_subscribers_key" ON "audience_spaces"("creatorId")
  WHERE "status" = 'ACTIVE' AND "audience" = 'SUBSCRIBERS';
CREATE UNIQUE INDEX "audience_spaces_active_tier_key" ON "audience_spaces"("creatorId", "minimumTierId")
  WHERE "status" = 'ACTIVE' AND "audience" = 'TIER';
