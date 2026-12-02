import { randomUUID } from "node:crypto";
import { audienceSpaceUri, spaceRecordUri, type AudienceSpaceStore } from "@foryour-fans/atproto";
import { AtprotoSpacesContentRepository, SpacePostBodies } from "@foryour-fans/content";
import type { SubscriptionStatus } from "@foryour-fans/database";
import { decryptText, encryptBytes, encryptText, generateContentKey, unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import { KeyGrantService } from "@foryour-fans/subscriptions";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { fakeDeleteAtRecord, fakePublishAtRecord, fakeReadAtRecord } from "./fakes.js";
import { cleanupUser, loginAndBecomeCreator, loginNewUser, prisma, redis, uniqueHandle, type TestSession } from "./helpers.js";

/**
 * Spaces step 05d: the security matrix for space posts, through the real
 * routes. For every actor, the web read path (GET /posts/:id) and the key
 * grant (POST /content-keys/grant) must agree, and a body must never reach
 * anyone the entitlement check denies, or any public surface.
 */

const WRAP = "spaces-verification-wrap-secret";
const SUBS_BODY = `subscribers body ${randomUUID()}`;
const GOLD_BODY = `gold tier body ${randomUUID()}`;

function memorySpaceStore(): AudienceSpaceStore {
  let n = 0;
  return {
    createAudienceSpace: async (did, { skey }) => ({ spaceUri: audienceSpaceUri(did, skey) }),
    putSpaceRecord: async (did, spaceUri, { collection, rkey }) => ({ uri: spaceRecordUri(spaceUri, did, collection, rkey), cid: `bafyver${++n}` }),
    deleteSpaceRecord: async () => {},
    uploadBlob: async () => ({ blob: {}, cid: `bafkver${++n}` }),
  };
}

const unwrap = (w: string) => unwrapContentKey(w, WRAP);
const overrides = () => ({
  contentRepository: new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: fakePublishAtRecord().publish,
    deleteAtRecord: fakeDeleteAtRecord().del,
    readAtRecord: fakeReadAtRecord,
    listAtRecords: async () => ({ records: [] }),
    crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (key) => wrapContentKey(key, WRAP) },
    config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
    spaceStore: memorySpaceStore(),
    managingApp: "did:web:api.foryour.test#foryour_fans_spaces",
    isSpacesCreator: () => true,
    readMediaBytes: async () => new Uint8Array(),
  }),
  spacePostBodies: new SpacePostBodies(prisma, {
    unwrapKey: unwrap,
    decryptText: (p, k) => decryptText(p as Parameters<typeof decryptText>[0], k),
  }),
  keyGrantService: new KeyGrantService(prisma, unwrap),
});

const sessions: TestSession[] = [];
let creator: TestSession;
let creatorId: string;
const tiers: Record<"bronze" | "gold" | "platinum", string> = { bronze: "", gold: "", platinum: "" };
const posts = { subs: { id: "", uri: "" }, gold: { id: "", uri: "" } };

async function actor(name: string, sub?: { tier: keyof typeof tiers; status: SubscriptionStatus; lapsed?: boolean }) {
  const s = await loginNewUser(uniqueHandle(name), overrides());
  sessions.push(s);
  if (sub) {
    const user = await prisma.user.findUniqueOrThrow({ where: { did: s.did } });
    const now = Date.now();
    await prisma.subscription.create({
      data: {
        subscriberUserId: user.id,
        creatorId,
        tierId: tiers[sub.tier],
        status: sub.status,
        provider: "fake",
        providerSubscriptionId: `ver-${randomUUID()}`,
        priceCentsAtSubscription: 500,
        currencyAtSubscription: "usd",
        currentPeriodStart: new Date(now - 10 * 86_400_000),
        currentPeriodEnd: new Date(sub.lapsed ? now - 86_400_000 : now + 20 * 86_400_000),
      },
    });
  }
  return s;
}

const read = (s: TestSession | null, id: string) =>
  (s ?? creator).app.inject({ method: "GET", url: `/posts/${id}`, ...(s ? { cookies: { ff_session: s.sessionId } } : {}) });
const grant = (s: TestSession, subjectUri: string) =>
  s.app.inject({
    method: "POST",
    url: "/content-keys/grant",
    cookies: { ff_session: s.sessionId },
    headers: { "x-csrf-token": s.csrfToken },
    payload: { subjectUri },
  });

beforeAll(async () => {
  creator = await loginAndBecomeCreator(uniqueHandle("vercreator"), overrides());
  sessions.push(creator);
  creatorId = (await prisma.creator.findUniqueOrThrow({ where: { did: creator.did } })).id;
  for (const [name, sortOrder] of [["bronze", 1], ["gold", 2], ["platinum", 3]] as const) {
    tiers[name] = (
      await prisma.subscriptionTier.create({
        data: { creatorId, name, priceCents: 100 * sortOrder, currency: "usd", sortOrder, atRkey: `ver-${randomUUID()}` },
      })
    ).id;
  }
  const publish = async (payload: Record<string, unknown>) => {
    const res = await creator.app.inject({
      method: "POST",
      url: "/creators/me/posts",
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload,
    });
    expect(res.statusCode).toBe(201);
    const id = (res.json() as { id: string }).id;
    const row = await prisma.post.findUniqueOrThrow({ where: { id } });
    expect(row.accessPolicyUri).toMatch(/^at:space\//);
    return { id, uri: row.sourceUri! };
  };
  posts.subs = await publish({ visibility: "SUBSCRIBERS", text: SUBS_BODY });
  posts.gold = await publish({ visibility: "TIER", minimumTierId: tiers.gold, text: GOLD_BODY });
});

afterAll(async () => {
  for (const s of sessions) {
    await s.app.close();
    await cleanupUser(s.did);
  }
  await prisma.$disconnect();
  redis.disconnect();
});

type Expect = { subs: boolean; gold: boolean };
const MATRIX: Array<{ name: string; sub?: Parameters<typeof actor>[1]; blocked?: boolean; expect: Expect }> = [
  { name: "gold-active", sub: { tier: "gold", status: "ACTIVE" }, expect: { subs: true, gold: true } },
  { name: "platinum-active", sub: { tier: "platinum", status: "ACTIVE" }, expect: { subs: true, gold: true } },
  { name: "bronze-active", sub: { tier: "bronze", status: "ACTIVE" }, expect: { subs: true, gold: false } },
  { name: "gold-pending", sub: { tier: "gold", status: "PENDING" }, expect: { subs: false, gold: false } },
  { name: "gold-pastdue", sub: { tier: "gold", status: "PAST_DUE" }, expect: { subs: false, gold: false } },
  { name: "gold-canceled", sub: { tier: "gold", status: "CANCELED" }, expect: { subs: false, gold: false } },
  { name: "gold-expired", sub: { tier: "gold", status: "EXPIRED" }, expect: { subs: false, gold: false } },
  { name: "gold-lapsed", sub: { tier: "gold", status: "ACTIVE", lapsed: true }, expect: { subs: false, gold: false } },
  { name: "gold-blocked", sub: { tier: "gold", status: "ACTIVE" }, blocked: true, expect: { subs: false, gold: false } },
  { name: "stranger", expect: { subs: false, gold: false } },
];

describe("space post access matrix (step 05d)", () => {
  it("anonymous viewers get locked stubs and never a body", async () => {
    for (const p of [posts.subs, posts.gold]) {
      const res = await read(null, p.id);
      expect(res.json()).toMatchObject({ locked: true });
      expect(res.body).not.toContain(SUBS_BODY);
      expect(res.body).not.toContain(GOLD_BODY);
    }
  });

  it("the creator reads both and can get both keys", async () => {
    expect((await read(creator, posts.subs.id)).json()).toMatchObject({ text: SUBS_BODY });
    expect((await read(creator, posts.gold.id)).json()).toMatchObject({ text: GOLD_BODY });
    expect((await grant(creator, posts.gold.uri)).statusCode).toBe(200);
  });

  for (const row of MATRIX) {
    it(`${row.name}: read path and key grant agree (subs ${row.expect.subs ? "✓" : "✗"}, gold ${row.expect.gold ? "✓" : "✗"})`, async () => {
      const s = await actor(row.name, row.sub);
      if (row.blocked) {
        const user = await prisma.user.findUniqueOrThrow({ where: { did: s.did } });
        await prisma.creatorBlock.create({ data: { creatorId, blockedUserId: user.id } });
      }
      for (const [key, body] of [["subs", SUBS_BODY], ["gold", GOLD_BODY]] as const) {
        const res = await read(s, posts[key].id);
        const keyRes = await grant(s, posts[key].uri);
        if (row.expect[key]) {
          expect(res.json()).toMatchObject({ locked: false, text: body });
          expect(keyRes.statusCode).toBe(200);
        } else {
          expect(res.json()).toMatchObject({ locked: true });
          expect(res.body).not.toContain(body);
          expect(keyRes.statusCode).toBe(403);
          expect(keyRes.body).not.toContain("contentKey");
        }
      }
      if (row.blocked) await prisma.creatorBlock.deleteMany({ where: { creatorId } });
    });
  }

  it("keeps bodies off public and listing surfaces", async () => {
    const anon = (url: string) => creator.app.inject({ method: "GET", url });
    for (const url of ["/feed", `/creators/${creator.handle}/feed`, `/creators/${creator.handle}/posts`, `/search?q=${encodeURIComponent("tier body")}`, "/discover"]) {
      const res = await anon(url);
      expect(res.body, url).not.toContain(SUBS_BODY);
      expect(res.body, url).not.toContain(GOLD_BODY);
    }
    // Postgres holds ciphertext only.
    for (const p of [posts.subs, posts.gold]) {
      const row = await prisma.post.findUniqueOrThrow({ where: { id: p.id } });
      expect(row.text).toBe("");
      expect(JSON.stringify(row)).not.toContain("body");
    }
  });

  it("a missing key mapping fails closed: unavailable to the entitled, 404 from the grant", async () => {
    const s = await actor("gold-nokey", { tier: "gold", status: "ACTIVE" });
    const key = await prisma.contentKey.findUniqueOrThrow({ where: { postId: posts.subs.id } });
    await prisma.contentKey.delete({ where: { id: key.id } });
    try {
      expect((await read(s, posts.subs.id)).json()).toMatchObject({ locked: false, text: "", bodyUnavailable: true });
      expect((await grant(s, posts.subs.uri)).statusCode).toBe(404);
    } finally {
      await prisma.contentKey.create({ data: { ...key } });
    }
    expect((await read(s, posts.subs.id)).json()).toMatchObject({ text: SUBS_BODY });
  });

  it("a deactivated creator's posts disappear and their keys stop being granted", async () => {
    const s = await actor("gold-deactivated", { tier: "gold", status: "ACTIVE" });
    await prisma.creator.update({ where: { id: creatorId }, data: { status: "SUSPENDED" } });
    try {
      expect((await read(s, posts.gold.id)).statusCode).toBe(404);
      expect((await grant(s, posts.gold.uri)).statusCode).toBe(403);
    } finally {
      await prisma.creator.update({ where: { id: creatorId }, data: { status: "ACTIVE" } });
    }
  });

  it("counts body outcomes without identifiers", async () => {
    const res = await creator.app.inject({ method: "GET", url: "/metrics" });
    const lines = res.body.split("\n").filter((l) => l.startsWith("spaces_post_bodies_total"));
    expect(lines.some((l) => l.includes('outcome="revealed"'))).toBe(true);
    expect(res.body).not.toContain(creator.did);
    expect(res.body).not.toMatch(/at:space\//);
  });
});
