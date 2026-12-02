import type { AudienceSpace, ContentKeyAudience, PrismaClient } from "@foryour-fans/database";
import { AtRecordPublishError, AUDIENCE_SPACE_TYPE, nextTid, type AudienceSpaceStore } from "@foryour-fans/atproto";

/**
 * The ACTIVE audience space for this audience (subscribers, or a minimum
 * tier), creating it on the creator's PDS first if needed. Shared by the
 * publish path (AtprotoSpacesContentRepository) and the step 04 migration.
 *
 * PDS first, then the row: a failure in between leaves at most an empty
 * space on the PDS, which the next call can't see and so replaces, never a
 * row pointing at no space. A concurrent creator for the same audience
 * loses on the partial unique index and reuses the winner's row.
 */
export async function ensureAudienceSpace(
  prisma: PrismaClient,
  spaceStore: AudienceSpaceStore,
  managingApp: string,
  params: { creatorId: string; creatorDid: string; audience: ContentKeyAudience; minimumTierId: string | null },
): Promise<AudienceSpace> {
  const { creatorId, creatorDid, audience } = params;
  const tierId = audience === "TIER" ? params.minimumTierId : null;
  if (audience === "TIER" && !tierId) {
    throw new AtRecordPublishError("A TIER post needs a minimum tier to choose its audience space.", undefined);
  }
  const where = { creatorId, status: "ACTIVE" as const, audience, minimumTierId: tierId } as const;
  const existing = await prisma.audienceSpace.findFirst({ where });
  if (existing) {
    return existing;
  }

  const skey = nextTid();
  const { spaceUri } = await spaceStore.createAudienceSpace(creatorDid, { managingApp, skey });
  try {
    return await prisma.audienceSpace.create({
      data: {
        creatorId,
        authorityDid: creatorDid,
        spaceType: AUDIENCE_SPACE_TYPE,
        skey,
        spaceUri,
        audience,
        minimumTierId: tierId,
        managingApp,
      },
    });
  } catch (error) {
    const winner = await prisma.audienceSpace.findFirst({ where });
    if (winner) {
      return winner;
    }
    throw error;
  }
}
