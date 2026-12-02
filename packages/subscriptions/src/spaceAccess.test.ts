import { randomUUID } from "node:crypto";
import { audienceSpaceUri } from "@foryour-fans/atproto";
import { getPrismaClient, type PrismaClient, type SubscriptionStatus } from "@foryour-fans/database";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { canAccess, evaluateEntitlement } from "./entitlements.js";
import {
  AudienceSpaceTierError,
  evaluateSpaceAccess,
  isKnownSpaceAuthority,
  registerAudienceSpace,
  type SpaceAccessParams,
} from "./spaceAccess.js";

const prisma: PrismaClient = getPrismaClient();
const MANAGING_APP = "did:web:foryour.fans#foryour_fans_spaces";
const OUR_CLIENT = "https://foryour.fans/api/oauth/client-metadata.json";

function newDid(): string {
  return `did:plc:test${randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

interface Creator {
  did: string;
  id: string;
  lowTierId: string;
  highTierId: string;
}

const created: { creatorIds: string[]; dids: string[] } = { creatorIds: [], dids: [] };

async function makeCreator(): Promise<Creator> {
  const did = newDid();
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  const low = await prisma.subscriptionTier.create({
    data: { creatorId: creator.id, name: "Low", priceCents: 300, currency: "usd", sortOrder: 1, atRkey: randomUUID() },
  });
  const high = await prisma.subscriptionTier.create({
    data: { creatorId: creator.id, name: "High", priceCents: 900, currency: "usd", sortOrder: 2, atRkey: randomUUID() },
  });
  created.creatorIds.push(creator.id);
  created.dids.push(did);
  return { did, id: creator.id, lowTierId: low.id, highTierId: high.id };
}

async function makeFan(): Promise<{ did: string; id: string }> {
  const did = newDid();
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  created.dids.push(did);
  return { did, id: user.id };
}

async function subscribe(
  fanId: string,
  creator: Creator,
  status: SubscriptionStatus,
  opts: { tierId?: string; currentPeriodEnd?: Date | null } = {},
) {
  return prisma.subscription.create({
    data: {
      subscriberUserId: fanId,
      creatorId: creator.id,
      tierId: opts.tierId ?? creator.lowTierId,
      status,
      provider: "fake",
      providerSubscriptionId: randomUUID(),
      priceCentsAtSubscription: 300,
      currencyAtSubscription: "usd",
      currentPeriodEnd: opts.currentPeriodEnd === undefined ? new Date(Date.now() + 30 * 86400_000) : opts.currentPeriodEnd,
    },
  });
}

function params(spaceUri: string, authorityDid: string, overrides: Partial<SpaceAccessParams> = {}): SpaceAccessParams {
  return {
    authorityDid,
    spaceUri,
    spaceAuthorityDid: authorityDid,
    clientId: OUR_CLIENT,
    allowedClientIds: [OUR_CLIENT],
    managingApp: MANAGING_APP,
    ...overrides,
  };
}

afterEach(async () => {
  await prisma.audienceSpace.deleteMany({ where: { creatorId: { in: created.creatorIds } } });
  await prisma.creatorBlock.deleteMany({ where: { creatorId: { in: created.creatorIds } } });
  await prisma.subscription.deleteMany({ where: { creatorId: { in: created.creatorIds } } });
  await prisma.subscriptionTier.deleteMany({ where: { creatorId: { in: created.creatorIds } } });
  await prisma.creator.deleteMany({ where: { id: { in: created.creatorIds } } });
  await prisma.user.deleteMany({ where: { did: { in: created.dids } } });
  created.creatorIds = [];
  created.dids = [];
});

afterAll(async () => {
  await prisma.$disconnect();
});

describe("evaluateEntitlement (shared by canAccess, key grants, checkAccess)", () => {
  it("denies a creator-blocked fan even with an ACTIVE paid subscription", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    expect(await canAccess(prisma, { subscriberDid: fan.did, creatorDid: creator.did })).toBe(true);

    await prisma.creatorBlock.create({ data: { creatorId: creator.id, blockedUserId: fan.id } });
    expect(await evaluateEntitlement(prisma, { subscriberDid: fan.did, creatorDid: creator.did })).toEqual({
      allowed: false,
      reason: "blocked-by-creator",
    });
  });

  it("prefers a current ACTIVE row over a newer canceled one", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    await subscribe(fan.id, creator, "CANCELED");
    expect(await canAccess(prisma, { subscriberDid: fan.did, creatorDid: creator.did })).toBe(true);
  });

  it("denies a suspended creator's content to fans but not to the creator", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    await prisma.creator.update({ where: { id: creator.id }, data: { status: "SUSPENDED" } });
    expect(await evaluateEntitlement(prisma, { subscriberDid: fan.did, creatorDid: creator.did })).toMatchObject({
      reason: "creator-inactive",
    });
    expect(await canAccess(prisma, { subscriberDid: creator.did, creatorDid: creator.did })).toBe(true);
  });

  it("keeps access through a deactivated tier (grandfathering)", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE", { tierId: creator.highTierId });
    await prisma.subscriptionTier.updateMany({ where: { creatorId: creator.id }, data: { isActive: false } });
    expect(await canAccess(prisma, { subscriberDid: fan.did, creatorDid: creator.did, requiredTierId: creator.lowTierId })).toBe(true);
  });
});

describe("evaluateSpaceAccess", () => {
  async function subscribersSpace(creator: Creator) {
    return registerAudienceSpace(prisma, { creatorId: creator.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
  }

  it("grants read (never write) to an ACTIVE subscriber via an allowlisted client", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const space = await subscribersSpace(creator);

    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toEqual({
      read: true,
      write: false,
      reason: "subscription",
    });
  });

  it("grants the creator read and write in their own space", async () => {
    const creator = await makeCreator();
    const space = await subscribersSpace(creator);
    expect(
      await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: creator.did, clientId: undefined })),
    ).toMatchObject({ read: true, write: true });
  });

  it.each([
    ["PENDING", "subscription-not-active"],
    ["PAST_DUE", "subscription-past-due"],
    ["CANCELED", "subscription-canceled"],
    ["EXPIRED", "subscription-expired"],
  ] as const)("denies a %s subscription (%s)", async (status, reason) => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, status);
    const space = await subscribersSpace(creator);
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toEqual({
      read: false,
      write: false,
      reason,
    });
  });

  it("denies a lapsed ACTIVE subscription whose period has ended", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE", { currentPeriodEnd: new Date(Date.now() - 1000) });
    const space = await subscribersSpace(creator);
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toMatchObject({
      read: false,
      reason: "subscription-lapsed",
    });
  });

  it("denies a missing repo (anonymous credential mint)", async () => {
    const creator = await makeCreator();
    const space = await subscribersSpace(creator);
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did))).toMatchObject({
      read: false,
      reason: "anonymous",
    });
  });

  it("denies a missing or non-allowlisted client id", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const space = await subscribersSpace(creator);
    for (const clientId of [undefined, "https://other.app/client-metadata.json"]) {
      expect(
        await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did, clientId })),
      ).toMatchObject({ read: false, reason: "client-not-allowed" });
    }
  });

  it("denies when the verified issuer is not the space's authority", async () => {
    const creator = await makeCreator();
    const other = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const space = await subscribersSpace(creator);
    expect(
      await evaluateSpaceAccess(prisma, params(space.spaceUri, other.did, { repoDid: fan.did, spaceAuthorityDid: creator.did })),
    ).toMatchObject({ read: false, reason: "authority-mismatch" });
  });

  it("denies a space URI we never mapped, even under a real creator", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const uri = audienceSpaceUri(creator.did, "unmapped");
    expect(await evaluateSpaceAccess(prisma, params(uri, creator.did, { repoDid: fan.did }))).toMatchObject({
      read: false,
      reason: "unknown-space",
    });
  });

  it("denies a retired space and a different managing app", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const space = await subscribersSpace(creator);
    expect(
      await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did, managingApp: "did:web:other#x" })),
    ).toMatchObject({ read: false, reason: "managing-app-mismatch" });
    await prisma.audienceSpace.update({ where: { id: space.id }, data: { status: "RETIRED" } });
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toMatchObject({
      read: false,
      reason: "space-retired",
    });
  });

  it("denies a space its authority deleted (step 06c), even to the authority", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    const space = await subscribersSpace(creator);
    await prisma.audienceSpace.update({ where: { id: space.id }, data: { status: "DELETED" } });
    for (const repoDid of [fan.did, creator.did]) {
      expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid }))).toMatchObject({
        read: false,
        write: false,
      });
    }
  });

  it("denies a subscriber of a different creator", async () => {
    const creator = await makeCreator();
    const other = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, other, "ACTIVE");
    const space = await subscribersSpace(creator);
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toMatchObject({
      read: false,
      reason: "no-subscription",
    });
  });

  it("denies a creator-blocked subscriber", async () => {
    const creator = await makeCreator();
    const fan = await makeFan();
    await subscribe(fan.id, creator, "ACTIVE");
    await prisma.creatorBlock.create({ data: { creatorId: creator.id, blockedUserId: fan.id } });
    const space = await subscribersSpace(creator);
    expect(await evaluateSpaceAccess(prisma, params(space.spaceUri, creator.did, { repoDid: fan.did }))).toMatchObject({
      read: false,
      reason: "blocked-by-creator",
    });
  });

  describe("minimum-tier spaces", () => {
    it("admits the tier and higher, denies lower, and follows tier reordering", async () => {
      const creator = await makeCreator();
      const lowFan = await makeFan();
      const highFan = await makeFan();
      await subscribe(lowFan.id, creator, "ACTIVE", { tierId: creator.lowTierId });
      await subscribe(highFan.id, creator, "ACTIVE", { tierId: creator.highTierId });
      const lowSpace = await registerAudienceSpace(prisma, {
        creatorId: creator.id,
        audience: "TIER",
        minimumTierId: creator.lowTierId,
        managingApp: MANAGING_APP,
      });
      const highSpace = await registerAudienceSpace(prisma, {
        creatorId: creator.id,
        audience: "TIER",
        minimumTierId: creator.highTierId,
        managingApp: MANAGING_APP,
      });

      const read = async (spaceUri: string, did: string) =>
        (await evaluateSpaceAccess(prisma, params(spaceUri, creator.did, { repoDid: did }))).read;

      expect(await read(lowSpace.spaceUri, lowFan.did)).toBe(true);
      expect(await read(lowSpace.spaceUri, highFan.did)).toBe(true);
      expect(await read(highSpace.spaceUri, highFan.did)).toBe(true);
      expect(await read(highSpace.spaceUri, lowFan.did)).toBe(false);

      // Reorder: "Low" now ranks above "High". The mapping is by tier id, so
      // each space follows its tier, and the decision follows the new order.
      await prisma.subscriptionTier.update({ where: { id: creator.lowTierId }, data: { sortOrder: 3 } });
      expect(await read(highSpace.spaceUri, lowFan.did)).toBe(true);
      expect(await read(lowSpace.spaceUri, highFan.did)).toBe(false);
    });
  });
});

describe("registerAudienceSpace", () => {
  it("is idempotent per active audience and uses opaque keys", async () => {
    const creator = await makeCreator();
    const a = await registerAudienceSpace(prisma, { creatorId: creator.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
    const b = await registerAudienceSpace(prisma, { creatorId: creator.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
    expect(b.id).toBe(a.id);
    expect(a.spaceUri).toBe(audienceSpaceUri(creator.did, a.skey));
    expect(a.skey).not.toMatch(/low|high|subscriber/i);
    expect(await isKnownSpaceAuthority(prisma, creator.did)).toBe(true);
    expect(await isKnownSpaceAuthority(prisma, newDid())).toBe(false);
  });

  it("rejects another creator's tier and malformed audiences", async () => {
    const creator = await makeCreator();
    const other = await makeCreator();
    await expect(
      registerAudienceSpace(prisma, { creatorId: creator.id, audience: "TIER", minimumTierId: other.lowTierId, managingApp: MANAGING_APP }),
    ).rejects.toBeInstanceOf(AudienceSpaceTierError);
    await expect(
      registerAudienceSpace(prisma, { creatorId: creator.id, audience: "TIER", managingApp: MANAGING_APP }),
    ).rejects.toBeInstanceOf(AudienceSpaceTierError);
    await expect(
      registerAudienceSpace(prisma, {
        creatorId: creator.id,
        audience: "SUBSCRIBERS",
        minimumTierId: creator.lowTierId,
        managingApp: MANAGING_APP,
      }),
    ).rejects.toBeInstanceOf(AudienceSpaceTierError);
  });

  it("the database refuses a second active space for the same audience", async () => {
    const creator = await makeCreator();
    const a = await registerAudienceSpace(prisma, { creatorId: creator.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
    await expect(
      prisma.audienceSpace.create({
        data: { ...a, id: undefined, skey: "dup", spaceUri: audienceSpaceUri(creator.did, "dup"), createdAt: undefined, updatedAt: undefined },
      }),
    ).rejects.toThrow();
  });
});
