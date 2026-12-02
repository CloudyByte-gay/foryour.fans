import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import { audienceSpaceUri, MANAGEDSPACE_CHECK_ACCESS_LXM } from "@foryour-fans/atproto";
import { LikeService, PrivateContentRepository } from "@foryour-fans/content";
import { FakeObjectStorage, fixedResultMediaProcessor } from "@foryour-fans/media";
import { PassthroughContentClassifier } from "@foryour-fans/moderation";
import { FakePaymentProvider, FakePayoutProvider, fakeWebhookDelivery, registerAudienceSpace } from "@foryour-fans/subscriptions";
import type { FastifyInstance } from "fastify";
import { afterAll, afterEach, beforeEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { createFakeOAuthClient, fakeDeleteAtRecord, fakeFetchProfile, fakePublishAtRecord, fakeReadAtRecord } from "./fakes.js";
import {
  cleanupUser,
  createTierFor,
  loginAndBecomeCreator,
  loginNewUser,
  prisma,
  redis,
  subscribeAndActivate,
  uniqueHandle,
  type TestSession,
} from "./helpers.js";
import { testEnv } from "./testEnv.js";

const MANAGING_APP = "did:web:foryour.test#foryour_fans_spaces";
const OUR_CLIENT = "http://127.0.0.1:3000/api/oauth/client-metadata.json";
const PATH = `/xrpc/${MANAGEDSPACE_CHECK_ACCESS_LXM}`;

/** The space authorities' signing keys, as their DID documents would publish them. */
const keys = new Map<string, Secp256k1Keypair>();
const resolvedDids: string[] = [];

function spacesApp(envOverrides: Record<string, string> = {}): FastifyInstance {
  const publish = fakePublishAtRecord();
  const del = fakeDeleteAtRecord();
  return buildApp({
    env: testEnv({
      ATPROTO_SPACES_ENABLED: "true",
      ATPROTO_SPACES_MANAGING_APP: MANAGING_APP,
      ATPROTO_SPACES_CREATOR_DIDS: [...keys.keys()].join(","),
      ...envOverrides,
    }),
    checkDatabaseConnection: async () => {},
    redis,
    prisma,
    oauthClient: createFakeOAuthClient(),
    fetchProfile: fakeFetchProfile({ did: "did:plc:unused", handle: "unused.test" }),
    publishAtRecord: publish.publish,
    deleteAtRecord: del.del,
    paymentProvider: new FakePaymentProvider(),
    payoutProvider: new FakePayoutProvider(),
    contentRepository: new PrivateContentRepository(prisma, publish.publish, del.del),
    likeService: new LikeService(prisma, {
      publishAtRecord: publish.publish,
      deleteAtRecord: del.del,
      readAtRecord: fakeReadAtRecord,
      atEnabled: false,
    }),
    objectStorage: new FakeObjectStorage(),
    mediaProcessor: fixedResultMediaProcessor("ready"),
    classifier: new PassthroughContentClassifier(),
    resolveSpaceSigningKey: async (did) => {
      resolvedDids.push(did);
      const key = keys.get(did);
      if (!key) throw new Error(`no DID document for ${did}`);
      return key.did();
    },
  });
}

async function authHeader(iss: string, overrides: { aud?: string; keypair?: Secp256k1Keypair; exp?: number } = {}) {
  const jwt = await createServiceJwt({
    iss,
    aud: overrides.aud ?? MANAGING_APP,
    lxm: MANAGEDSPACE_CHECK_ACCESS_LXM,
    keypair: overrides.keypair ?? keys.get(iss)!,
    exp: overrides.exp,
  });
  return `Bearer ${jwt}`;
}

function query(params: Record<string, string | undefined>): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) if (value !== undefined) search.set(key, value);
  return `${PATH}?${search.toString()}`;
}

let creator: TestSession;
let fan: TestSession;
let app: FastifyInstance;
let spaceUri: string;
let tierId: string;

beforeEach(async () => {
  creator = await loginAndBecomeCreator(uniqueHandle("sp-creator"));
  fan = await loginNewUser(uniqueHandle("sp-fan"));
  keys.set(creator.did, await Secp256k1Keypair.create());
  resolvedDids.length = 0;
  tierId = await createTierFor(creator, { name: "Members", priceCents: 500 });
  const row = await prisma.creator.findUniqueOrThrow({ where: { did: creator.did } });
  spaceUri = (await registerAudienceSpace(prisma, { creatorId: row.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP })).spaceUri;
  app = spacesApp();
});

afterEach(async () => {
  await app.close();
  keys.delete(creator.did);
  await cleanupUser(creator.did);
  await cleanupUser(fan.did);
});

afterAll(async () => {
  await prisma.$disconnect();
});

async function check(params: Record<string, string | undefined>, authorization?: string) {
  return app.inject({
    method: "GET",
    url: query(params),
    headers: authorization === undefined ? {} : { authorization },
  });
}

describe("disabled (default)", () => {
  it("does not register checkAccess at all", async () => {
    const res = await fan.app.inject({ method: "GET", url: query({ space: spaceUri, repo: fan.did }) });
    expect(res.statusCode).toBe(404);
  });
});

describe("GET /xrpc/com.atproto.managedspace.checkAccess", () => {
  it("grants read (not write) to an active subscriber and revokes on cancel", async () => {
    await subscribeAndActivate(fan, creator, tierId);
    const ok = await check({ space: spaceUri, repo: fan.did, clientId: OUR_CLIENT }, await authHeader(creator.did));
    expect(ok.statusCode).toBe(200);
    expect(ok.json()).toEqual({ read: true, write: false });
    expect(ok.headers["cache-control"]).toBe("no-store");

    // Cancel through the real webhook path; the next credential mint is denied.
    const sub = await prisma.subscription.findFirstOrThrow({ where: { subscriberUser: { did: fan.did } } });
    const { rawBody } = fakeWebhookDelivery("subscription.canceled", sub.providerSubscriptionId!);
    await fan.app.inject({ method: "POST", url: "/webhooks/fake", headers: { "content-type": "application/json" }, payload: rawBody });

    const denied = await check({ space: spaceUri, repo: fan.did, clientId: OUR_CLIENT }, await authHeader(creator.did));
    expect(denied.json()).toEqual({ read: false, write: false });
  });

  it("denies a fan the creator blocked through the API", async () => {
    await subscribeAndActivate(fan, creator, tierId);
    const block = await creator.app.inject({
      method: "POST",
      url: "/creators/me/blocks",
      cookies: { ff_session: creator.sessionId },
      headers: { "x-csrf-token": creator.csrfToken },
      payload: { identifier: fan.handle },
    });
    expect(block.statusCode).toBeLessThan(300);
    const res = await check({ space: spaceUri, repo: fan.did, clientId: OUR_CLIENT }, await authHeader(creator.did));
    expect(res.json()).toEqual({ read: false, write: false });
  });

  it("gives the creator read and write", async () => {
    const res = await check({ space: spaceUri, repo: creator.did }, await authHeader(creator.did));
    expect(res.json()).toEqual({ read: true, write: true });
  });

  it("denies an anonymous mint (no repo) and an unattested client", async () => {
    await subscribeAndActivate(fan, creator, tierId);
    expect((await check({ space: spaceUri }, await authHeader(creator.did))).json()).toEqual({ read: false, write: false });
    expect((await check({ space: spaceUri, repo: fan.did }, await authHeader(creator.did))).json()).toEqual({
      read: false,
      write: false,
    });
  });

  it("honours ATPROTO_SPACES_ALLOWED_CLIENT_IDS instead of the default client", async () => {
    await subscribeAndActivate(fan, creator, tierId);
    await app.close();
    app = spacesApp({ ATPROTO_SPACES_ALLOWED_CLIENT_IDS: "https://reader.example/client.json" });
    expect((await check({ space: spaceUri, repo: fan.did, clientId: OUR_CLIENT }, await authHeader(creator.did))).json()).toMatchObject({
      read: false,
    });
    expect(
      (await check({ space: spaceUri, repo: fan.did, clientId: "https://reader.example/client.json" }, await authHeader(creator.did))).json(),
    ).toMatchObject({ read: true });
  });

  it("401s without service auth, with a forged key, the wrong audience, or an expired token", async () => {
    const forger = await Secp256k1Keypair.create();
    for (const authorization of [
      undefined,
      "Bearer garbage",
      await authHeader(creator.did, { keypair: forger }),
      await authHeader(creator.did, { aud: "did:web:someone.else#svc" }),
      await authHeader(creator.did, { exp: Math.floor(Date.now() / 1000) - 10 }),
    ]) {
      const res = await check({ space: spaceUri, repo: creator.did }, authorization);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toHaveProperty("error");
    }
  });

  it("401s a replayed token", async () => {
    const header = await authHeader(creator.did);
    expect((await check({ space: spaceUri, repo: creator.did }, header)).statusCode).toBe(200);
    const replay = await check({ space: spaceUri, repo: creator.did }, header);
    expect(replay.statusCode).toBe(401);
    expect(replay.json()).toMatchObject({ error: "ReplayedJwt" });
  });

  it("never resolves a DID outside the cohort, even one with real spaces", async () => {
    const outsider = await loginAndBecomeCreator(uniqueHandle("sp-out"));
    try {
      const row = await prisma.creator.findUniqueOrThrow({ where: { did: outsider.did } });
      await registerAudienceSpace(prisma, { creatorId: row.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
      const outsiderKey = await Secp256k1Keypair.create();
      const jwt = await createServiceJwt({ iss: outsider.did, aud: MANAGING_APP, lxm: MANAGEDSPACE_CHECK_ACCESS_LXM, keypair: outsiderKey });
      const res = await check({ space: spaceUri, repo: outsider.did }, `Bearer ${jwt}`);
      expect(res.statusCode).toBe(401);
      expect(res.json()).toMatchObject({ error: "UnknownAuthority" });
      expect(resolvedDids).not.toContain(outsider.did);
    } finally {
      await cleanupUser(outsider.did);
    }
  });

  it("denies when a valid authority asks about another creator's space", async () => {
    const other = await loginAndBecomeCreator(uniqueHandle("sp-other"));
    keys.set(other.did, await Secp256k1Keypair.create());
    try {
      const row = await prisma.creator.findUniqueOrThrow({ where: { did: other.did } });
      await registerAudienceSpace(prisma, { creatorId: row.id, audience: "SUBSCRIBERS", managingApp: MANAGING_APP });
      await app.close();
      app = spacesApp();
      await subscribeAndActivate(fan, creator, tierId);
      // `other` signs a question about `creator`'s space.
      const res = await check({ space: spaceUri, repo: fan.did, clientId: OUR_CLIENT }, await authHeader(other.did));
      expect(res.json()).toEqual({ read: false, write: false });
    } finally {
      keys.delete(other.did);
      await cleanupUser(other.did);
    }
  });

  it("denies unknown, malformed and foreign-type space URIs", async () => {
    const header = async () => authHeader(creator.did);
    for (const space of [
      audienceSpaceUri(creator.did, "never-mapped"),
      `at:space/${creator.did}/com.example.forum/abc`,
      "not-a-space",
    ]) {
      const res = await check({ space, repo: creator.did }, await header());
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ read: false, write: false });
    }
  });

  it("400s a request without a space", async () => {
    const res = await check({ repo: creator.did }, await authHeader(creator.did));
    expect(res.statusCode).toBe(400);
    expect(res.json()).toMatchObject({ error: "InvalidRequest" });
  });
});
