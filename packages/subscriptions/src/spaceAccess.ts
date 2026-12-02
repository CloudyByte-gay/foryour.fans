import type { PrismaClient } from "@foryour-fans/database";
import { AUDIENCE_SPACE_TYPE, audienceSpaceUri, nextTid } from "@foryour-fans/atproto";
import { evaluateEntitlement, type EntitlementDenialReason } from "./entitlements.js";

/**
 * Domain policy behind the Spaces managing-app endpoint
 * (`com.atproto.managedspace.checkAccess`, apps/api routes/spaces.ts), step
 * 02 of prompts/atproto-spaces.md. Storage-agnostic: it reads only our own
 * mapping and entitlement data, and never trusts the caller for the audience.
 *
 * The caller must already have verified the space authority's service auth
 * and pass the verified `authorityDid`. Everything else here (the space URI,
 * `repo`, `clientId`) is request input and treated as untrusted.
 */
export interface SpaceAccessParams {
  /** Verified `iss` of the service-auth JWT. */
  authorityDid: string;
  /** The `space` query param, already canonicalised by the protocol layer. */
  spaceUri: string;
  /** The authority DID parsed out of `spaceUri`. */
  spaceAuthorityDid: string;
  /** The `repo` param: the account being checked. Absent = anonymous. */
  repoDid?: string;
  /** The attested OAuth client id of the requesting app, if any. */
  clientId?: string;
  /** Client ids allowed to read. Empty = no third-party reads at all. */
  allowedClientIds: readonly string[];
  /** Our `managingApp` (`did#serviceId`). The mapping must name the same one. */
  managingApp: string;
}

export type SpaceAccessDenialReason =
  | "authority-mismatch"
  | "unknown-space"
  | "space-retired"
  | "managing-app-mismatch"
  | "anonymous"
  | "client-not-allowed"
  | EntitlementDenialReason;

export interface SpaceAccessDecision {
  read: boolean;
  write: boolean;
  /** For logs/metrics only: never returned to the space host. */
  reason: "creator" | "subscription" | SpaceAccessDenialReason;
}

const deny = (reason: SpaceAccessDenialReason): SpaceAccessDecision => ({ read: false, write: false, reason });

/**
 * Decide read and write separately for one account in one audience space.
 *
 * - The service-auth issuer must be the authority named in the space URI,
 *   and that space must be one of OUR active mappings, for that same creator
 *   DID and managing app. Anything else denies.
 * - No `repo` → deny. The PDS omits it for anonymous reads; allowing that
 *   would let anyone mint a credential.
 * - The creator (authority) gets read and write. The reference PDS already
 *   short-circuits this case, but other hosts may not.
 * - Fans: write is always false (subscribers are readers in this release).
 *   Read requires an attested, allowlisted `clientId` (managedspace ignores
 *   `allowedApps`, so restricting apps is our job) and then the same
 *   entitlement decision as every other path, with the audience taken from
 *   the mapping (all subscribers, or a minimum tier).
 */
export async function evaluateSpaceAccess(prisma: PrismaClient, params: SpaceAccessParams): Promise<SpaceAccessDecision> {
  if (params.authorityDid !== params.spaceAuthorityDid) {
    return deny("authority-mismatch");
  }

  const space = await prisma.audienceSpace.findUnique({
    where: { spaceUri: params.spaceUri },
    include: { creator: true },
  });
  if (!space || space.authorityDid !== params.authorityDid || space.creator.did !== params.authorityDid) {
    return deny("unknown-space");
  }
  if (space.status !== "ACTIVE") {
    return deny("space-retired");
  }
  if (space.managingApp !== params.managingApp) {
    return deny("managing-app-mismatch");
  }

  if (!params.repoDid) {
    return deny("anonymous");
  }
  if (params.repoDid === params.authorityDid) {
    return { read: true, write: true, reason: "creator" };
  }

  if (!params.clientId || !params.allowedClientIds.includes(params.clientId)) {
    return deny("client-not-allowed");
  }

  if (space.audience === "TIER" && !space.minimumTierId) {
    // The DB check constraint forbids this; fail closed if it ever happens.
    return deny("unknown-tier");
  }
  const decision = await evaluateEntitlement(prisma, {
    subscriberDid: params.repoDid,
    creatorDid: params.authorityDid,
    requiredTierId: space.audience === "TIER" ? (space.minimumTierId ?? undefined) : undefined,
  });
  if (!decision.allowed) {
    return deny(decision.reason);
  }
  return { read: true, write: false, reason: "subscription" };
}

/**
 * Whether a DID is the authority of at least one active audience space.
 * Used to gate DID-document resolution during service-auth verification, so
 * a forged token can't make us fetch an arbitrary `did:web` (SSRF).
 */
export async function isKnownSpaceAuthority(prisma: PrismaClient, did: string): Promise<boolean> {
  const row = await prisma.audienceSpace.findFirst({
    where: { authorityDid: did, status: "ACTIVE", creator: { did } },
    select: { id: true },
  });
  return row !== null;
}

export class AudienceSpaceTierError extends Error {}

export interface RegisterAudienceSpaceParams {
  creatorId: string;
  audience: "SUBSCRIBERS" | "TIER";
  /** Required for TIER, forbidden for SUBSCRIBERS. Must belong to the creator. */
  minimumTierId?: string;
  managingApp: string;
}

/**
 * Record the mapping for a creator's audience space, with a fresh opaque
 * space key (a TID: independent of tier names, prices, order and any
 * subscriber). Idempotent per active audience: returns the existing active
 * mapping if there is one. Creating the space itself on the creator's PDS
 * (with a managedspace policy naming `managingApp`) is step 03; this row is
 * what `checkAccess` trusts once it exists.
 */
export async function registerAudienceSpace(prisma: PrismaClient, params: RegisterAudienceSpaceParams) {
  if ((params.audience === "TIER") !== Boolean(params.minimumTierId)) {
    throw new AudienceSpaceTierError("A TIER audience space needs exactly one minimum tier; a SUBSCRIBERS space needs none.");
  }
  const creator = await prisma.creator.findUniqueOrThrow({ where: { id: params.creatorId } });
  if (params.minimumTierId) {
    const tier = await prisma.subscriptionTier.findUnique({ where: { id: params.minimumTierId } });
    if (!tier || tier.creatorId !== creator.id) {
      throw new AudienceSpaceTierError("minimumTierId does not belong to this creator.");
    }
  }

  const existing = await prisma.audienceSpace.findFirst({
    where: {
      creatorId: creator.id,
      status: "ACTIVE",
      audience: params.audience,
      minimumTierId: params.minimumTierId ?? null,
    },
  });
  if (existing) {
    return existing;
  }

  const skey = nextTid();
  return prisma.audienceSpace.create({
    data: {
      creatorId: creator.id,
      authorityDid: creator.did,
      spaceType: AUDIENCE_SPACE_TYPE,
      skey,
      spaceUri: audienceSpaceUri(creator.did, skey),
      audience: params.audience,
      minimumTierId: params.minimumTierId ?? null,
      managingApp: params.managingApp,
    },
  });
}
