/*
 * A throwaway API server for the apps/web Playwright suite. It's the real
 * `buildApp` from src/, wired to the same fakes the API unit tests use
 * (test/fakes.ts) so a browser can complete the OAuth round trip with no
 * real AT handle and no interactive consent:
 *
 *   LoginForm -> POST /auth/atproto/start
 *             -> fake authorize() returns this API's own callback URL
 *             -> GET /auth/atproto/callback (fake callback + profile)
 *             -> sets real session cookies, 302 to <web>/auth/callback
 *
 * Run via tsx (not compiled — this file lives under test/, outside the build
 * graph). Needs real Postgres + Redis for session storage.
 *
 * WEB PHASE 6 additions:
 *  - a second seeded creator (`e2e-creator.test`) with one active tier, so the
 *    fixture identity has someone other than itself to subscribe to
 *    (subscribeToTier rejects self-subscription);
 *  - the fake payment/payout providers are pointed at in-process stub routes
 *    (`/__e2e__/checkout`, `/__e2e__/payout-onboarding`) instead of the
 *    unreachable `*.example` hosts, so the browser can actually follow the
 *    hosted-checkout / hosted-onboarding redirect;
 *  - the checkout stub fires the `subscription.activated` webhook on
 *    "payment", which is the only thing that moves a Subscription PENDING ->
 *    ACTIVE (packages/subscriptions/src/webhooks.ts).
 */
import { syncUserFromProfile } from "@foryour-fans/auth";
import { audienceSpaceUri, spaceRecordUri, type AudienceSpaceStore } from "@foryour-fans/atproto";
import { AtprotoSpacesContentRepository, FakePds, LikeService, SpacePostBodies } from "@foryour-fans/content";
import { getPrismaClient } from "@foryour-fans/database";
import {
  decryptText,
  encryptBytes,
  encryptText,
  fixedResultMediaProcessor,
  generateContentKey,
  unwrapContentKey,
  wrapContentKey,
  type ObjectStorage,
} from "@foryour-fans/media";
import { PassthroughContentClassifier } from "@foryour-fans/moderation";
import { getRedisClient } from "@foryour-fans/shared";
import {
  FakePaymentProvider,
  FakePayoutProvider,
  fakeWebhookDelivery,
  processWebhookEvent,
} from "@foryour-fans/subscriptions";
import { buildApp } from "../../src/app.js";
import { loadEnv } from "../../src/config/env.js";
import {
  createFakeOAuthClient,
  fakeDeleteAtRecord,
  fakeFetchProfile,
  fakePublishAtRecord,
} from "../fakes.js";

const env = loadEnv();
const prisma = getPrismaClient();
const redis = getRedisClient(env.REDIS_URL);

const FIXTURE_DID = "did:plc:teste2efakeuser00000000";

// A second creator the fixture identity can subscribe to. Seeded fresh on
// every boot (below) — the subscribe e2e never touches the fixture's own
// creator state, so it's robust to whatever the creator/tier specs left
// behind earlier in the same run.
const OTHER_CREATOR = {
  did: "did:plc:teste2eothercreator0000",
  handle: "e2e-creator.test",
  displayName: "E2E Creator Two",
  tierRkey: "e2e-seed-supporter-tier",
};

const SEED_DIDS = [FIXTURE_DID, OTHER_CREATOR.did];

// Start every run from a clean slate for the seeded identities so the
// "become a creator" e2e isn't blocked by a row left over from a prior run.
// Same FK ordering as helpers.ts `cleanupUser`: rows that reference a
// creator/user with no ON DELETE CASCADE (subscriptions, payout accounts,
// posts, tiers) must go first.
await prisma.subscription.deleteMany({
  where: {
    OR: [
      { subscriberUser: { did: { in: SEED_DIDS } } },
      { creator: { did: { in: SEED_DIDS } } },
    ],
  },
});
await prisma.payoutAccount.deleteMany({ where: { creator: { did: { in: SEED_DIDS } } } });
// Phase 14 (Trust and Safety): Report/ContentLabel/AuditLog reference User
// with no cascade on the actor side (reporterUserId/appliedByUserId/
// actorUserId) — same ordering, and same "subjectId is polymorphic with no
// real FK, so orphaning it is harmless" reasoning, as helpers.ts's own
// cleanupUser. Needed now that the report e2e (social.spec.ts) files a real
// report through this server rather than hitting a stub.
await prisma.report.deleteMany({ where: { reporterUser: { did: { in: SEED_DIDS } } } });
await prisma.contentLabel.deleteMany({ where: { appliedByUser: { did: { in: SEED_DIDS } } } });
await prisma.auditLog.deleteMany({ where: { actorUser: { did: { in: SEED_DIDS } } } });
// Phase 12 (Comments, Likes): same no-cascade RESTRICT FK onto Post as
// PostMedia — must go before Post is cleared. Scoped both ways: a seeded
// identity's own posts (as the parent) and any comment/like it authored on
// them (as the actor), the same OR shape helpers.ts's cleanupUser uses.
await prisma.like.deleteMany({
  where: { OR: [{ user: { did: { in: SEED_DIDS } } }, { post: { creator: { did: { in: SEED_DIDS } } } }] },
});
await prisma.comment.deleteMany({
  where: { OR: [{ authorUser: { did: { in: SEED_DIDS } } }, { post: { creator: { did: { in: SEED_DIDS } } } }] },
});
await prisma.postMedia.deleteMany({ where: { post: { creator: { did: { in: SEED_DIDS } } } } });
await prisma.post.deleteMany({ where: { creator: { did: { in: SEED_DIDS } } } });
await prisma.mediaAsset.deleteMany({ where: { creator: { did: { in: SEED_DIDS } } } });
await prisma.subscriptionTier.deleteMany({ where: { creator: { did: { in: SEED_DIDS } } } });
await prisma.creatorHandleHistory.deleteMany({ where: { did: { in: SEED_DIDS } } });
await prisma.creator.deleteMany({ where: { did: { in: SEED_DIDS } } });
await prisma.user.deleteMany({ where: { did: { in: SEED_DIDS } } });
await prisma.indexedCreatorProfile.deleteMany({ where: { did: { in: SEED_DIDS } } });

// Seed the second creator + one active tier.
const otherUser = await prisma.user.create({
  data: { did: OTHER_CREATOR.did, handle: OTHER_CREATOR.handle, displayName: OTHER_CREATOR.displayName },
});
const otherCreator = await prisma.creator.create({
  data: {
    userId: otherUser.id,
    did: OTHER_CREATOR.did,
    displayName: OTHER_CREATOR.displayName,
    bio: "Seeded by the e2e fake API so the fixture identity has someone to subscribe to.",
  },
});
await prisma.subscriptionTier.create({
  data: {
    creatorId: otherCreator.id,
    name: "Supporter",
    description: "Monthly support tier — seeded for the subscribe e2e.",
    priceCents: 500,
    currency: "usd",
    sortOrder: 0,
    isActive: true,
    atRkey: OTHER_CREATOR.tierRkey,
  },
});

// So the discover/search e2e (WEB PHASE 10) has a real, registered,
// enriched (tier count + from-price) card to find — GET /discover and
// GET /search only ever read `indexed_creator_profiles`, never `Creator`
// directly (apps/api/src/routes/discovery.ts).
await prisma.indexedCreatorProfile.create({
  data: { did: OTHER_CREATOR.did, handle: OTHER_CREATOR.handle, displayName: OTHER_CREATOR.displayName },
});

// The browser can't reach `https://fake-checkout.example`; point the fake
// providers at stub routes on this same server (reachable through the web
// app's /api/* proxy).
const CHECKOUT_BASE = `${env.PUBLIC_URL}/api/__e2e__/checkout`;
const PAYOUT_ONBOARDING_BASE = `${env.PUBLIC_URL}/api/__e2e__/payout-onboarding`;

const paymentProvider = new FakePaymentProvider({ checkoutBaseUrl: CHECKOUT_BASE });
const payoutProvider = new FakePayoutProvider({ onboardingBaseUrl: PAYOUT_ONBOARDING_BASE });

// In-process object storage for the media e2e (WEB PHASE 8). `FakeObjectStorage`
// hands out `https://fake-storage.test/...` URLs the browser can't reach; this
// one points upload/download at a real `/__e2e__/blob/*` route on this server,
// so the Playwright suite exercises the full presigned-PUT → signed-GET round
// trip through the web app's `/api/*` proxy.
const blobs = new Map<string, { body: Buffer; contentType: string }>();
const blobUrl = (key: string) => `${env.PUBLIC_URL}/api/__e2e__/blob/${key}`;
const e2eObjectStorage: ObjectStorage = {
  createUploadUrl: async ({ key, contentType }) => {
    blobs.set(key, { body: Buffer.alloc(0), contentType });
    return { uploadUrl: blobUrl(key), expiresAt: new Date(Date.now() + 600_000) };
  },
  createDownloadUrl: async ({ key }) => ({ downloadUrl: blobUrl(key), expiresAt: new Date(Date.now() + 600_000) }),
  deleteObject: async ({ key }) => {
    blobs.delete(key);
  },
};

// Exercise the dual-published-post path in the web e2e: a PUBLIC post is
// written to this in-memory FakePds as BOTH app.bsky.feed.post and
// fans.foryour.post (prompts/bluesky-public-posts.md), so the composer /
// feed / creator-page specs see a real "Bluesky" badge.
const pds = new FakePds();

// Spaces step 05d: every gated post the browser suite writes goes into an
// in-memory audience space (encrypted body + media, wrapped keys, ciphertext
// cache), and is read back through SpacePostBodies for entitled viewers. So
// the whole web e2e regression-tests the Spaces read/write path, and
// e2e/spaces.spec.ts checks what subscribers and strangers see.
const E2E_WRAP_SECRET = "e2e-spaces-wrap-secret-not-for-production";
let spaceCids = 0;
const spaceStore: AudienceSpaceStore = {
  createAudienceSpace: async (did, { skey }) => ({ spaceUri: audienceSpaceUri(did, skey) }),
  putSpaceRecord: async (did, spaceUri, { collection, rkey }) => ({
    uri: spaceRecordUri(spaceUri, did, collection, rkey),
    cid: `bafye2espace${++spaceCids}`,
  }),
  deleteSpaceRecord: async () => {},
  uploadBlob: async () => ({ blob: {}, cid: `bafke2espace${++spaceCids}` }),
};
const contentRepository = new AtprotoSpacesContentRepository(prisma, {
  publishAtRecord: pds.publish,
  deleteAtRecord: pds.delete,
  readAtRecord: pds.read,
  listAtRecords: pds.list,
  crypto: {
    generateContentKey,
    encryptText,
    encryptBytes,
    wrapKey: (key) => wrapContentKey(key, E2E_WRAP_SECRET),
  },
  resolveHandleToDid: async () => null,
  config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
  spaceStore,
  managingApp: "did:web:e2e.foryour.test#foryour_fans_spaces",
  isSpacesCreator: () => true,
  readMediaBytes: async (key) => new Uint8Array(blobs.get(key)?.body ?? Buffer.alloc(0)),
});
const spacePostBodies = new SpacePostBodies(prisma, {
  unwrapKey: (wrapped) => unwrapContentKey(wrapped, E2E_WRAP_SECRET),
  decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
});

// Likes dual-publish into the same in-memory FakePds, so the web e2e exercises
// the real AT-backed like path (fans.foryour.like + app.bsky.feed.like).
const likeService = new LikeService(prisma, {
  publishAtRecord: pds.publish,
  deleteAtRecord: pds.delete,
  readAtRecord: pds.read,
  atEnabled: true,
});

const app = buildApp({
  env,
  checkDatabaseConnection: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },
  redis,
  prisma,
  oauthClient: createFakeOAuthClient({
    // Send the browser straight back to our own callback route.
    authorize: async (_handle, options) =>
      new URL(`${env.PUBLIC_URL}/api/auth/atproto/callback?code=e2e&state=e2e&appstate=${options?.state ?? ""}`),
  }),
  fetchProfile: fakeFetchProfile({
    did: FIXTURE_DID,
    handle: "e2e-tester.test",
    displayName: "E2E Tester",
  }),
  publishAtRecord: fakePublishAtRecord().publish,
  deleteAtRecord: fakeDeleteAtRecord().del,
  paymentProvider,
  payoutProvider,
  contentRepository,
  spacePostBodies,
  likeService,
  objectStorage: e2eObjectStorage,
  mediaProcessor: fixedResultMediaProcessor("ready"),
  // Never resolve fixture DIDs over the network.
  resolveCreatorPdsUrl: async () => null,
  classifier: new PassthroughContentClassifier(),
});

// Raw-body parsers so the browser's presigned PUT of image/video bytes lands
// as a Buffer (the real API only parses JSON/text). Scoped to media types so
// nothing here touches webhook/JSON parsing.
for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", "video/mp4", "video/webm", "video/quicktime", "application/octet-stream"]) {
  app.addContentTypeParser(type, { parseAs: "buffer" }, (_req, body, done) => done(null, body));
}

// The stand-in for object storage's presigned URLs.
app.put("/__e2e__/blob/*", async (request, reply) => {
  const key = (request.params as Record<string, string>)["*"]!;
  const contentType = request.headers["content-type"] ?? "application/octet-stream";
  const body = request.body as Buffer;
  blobs.set(key, { body: Buffer.isBuffer(body) ? body : Buffer.from(body ?? []), contentType });
  return reply.status(200).send({ ok: true });
});

app.get("/__e2e__/blob/*", async (request, reply) => {
  const key = (request.params as Record<string, string>)["*"]!;
  const blob = blobs.get(key);
  if (!blob) return reply.status(404).send({ error: "no such blob" });
  return reply.type(blob.contentType).send(blob.body);
});

// Test-only: let the web Playwright suite simulate a creator changing their
// AT handle (what a real re-login against a PDS reporting a new handle would
// do — appends a CreatorHandleHistory row and overwrites User.handle), so it
// can assert the `/c/<oldhandle>` -> `/c/<newhandle>` redirect.
app.post("/__e2e__/simulate-handle-change", async (request, reply) => {
  const { did, newHandle } = (request.body ?? {}) as { did?: string; newHandle?: string };
  if (!did || !newHandle) {
    return reply.status(400).send({ error: "did and newHandle are required" });
  }
  await syncUserFromProfile(prisma, { did, handle: newHandle });
  return { ok: true };
});

// Test-only: real creator identity verification is submit-then-admin-
// approve (POST /creators/me/verification/submit, then
// POST /admin/creators/:id/verification/approve) — the fake OAuth flow
// above only ever logs the browser in as the one fixture identity, so
// there's no way to also drive that as a second, admin identity through the
// UI. This sets Creator.verificationStatus straight to VERIFIED, for specs
// that need a verified creator as setup (e.g. payout onboarding, WEB PHASE
// 14 audit fix — POST /creators/me/payout-account now requires it) without
// re-testing the submit/approve flow itself.
app.post("/__e2e__/verify-creator", async (request, reply) => {
  const { did } = (request.body ?? {}) as { did?: string };
  if (!did) {
    return reply.status(400).send({ error: "did is required" });
  }
  const creator = await prisma.creator.findUnique({ where: { did } });
  if (!creator) {
    return reply.status(404).send({ error: "no such creator" });
  }
  await prisma.creator.update({ where: { id: creator.id }, data: { verificationStatus: "VERIFIED" } });
  return { ok: true };
});

// Test-only (Spaces step 05d): publishes a SUBSCRIBERS post as the seeded
// OTHER_CREATOR through the real Spaces write path, so e2e/subscriber-spaces
// can check what an anonymous visitor and a subscriber see of a space post.
app.post("/__e2e__/spaces/seed-post", async (request, reply) => {
  const { text } = (request.body ?? {}) as { text?: string };
  if (!text) {
    return reply.status(400).send({ error: "text is required" });
  }
  const creator = await prisma.creator.findUniqueOrThrow({ where: { did: OTHER_CREATOR.did } });
  const post = await contentRepository.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text });
  return { id: post.id };
});

// Test-only: the fake OAuth flow above always logs the browser in as the one
// fixture identity (FIXTURE_DID), so there is no way for the Playwright suite
// to comment "as" a different user through the UI. This seeds a comment
// authored by the seeded OTHER_CREATOR identity instead, so the report-entry
// e2e (WEB PHASE 12/14) can exercise a comment that genuinely isn't the
// viewer's own — the isOwnComment gate it hides the report affordance behind
// (components/post/CommentThread.tsx) never applies to your own comment.
app.post("/__e2e__/comments/seed", async (request, reply) => {
  const { postId, text } = (request.body ?? {}) as { postId?: string; text?: string };
  if (!postId || !text) {
    return reply.status(400).send({ error: "postId and text are required" });
  }
  const comment = await prisma.comment.create({
    data: { postId, authorUserId: otherUser.id, text },
  });
  return { id: comment.id };
});

// Test-only: seed a like authored by the seeded OTHER_CREATOR identity (the
// fake OAuth flow can only log the browser in as FIXTURE_DID), so the
// "Liked by" list e2e can assert a liker that isn't the viewer.
app.post("/__e2e__/likes/seed", async (request, reply) => {
  const { postId } = (request.body ?? {}) as { postId?: string };
  if (!postId) {
    return reply.status(400).send({ error: "postId is required" });
  }
  const like = await prisma.like.upsert({
    where: { postId_userId: { postId, userId: otherUser.id } },
    create: { postId, userId: otherUser.id },
    update: {},
  });
  return { id: like.id };
});

// --- Stub hosted-checkout page (stands in for the payment provider's site) ---
//
// FakePaymentProvider.createSubscription hands the browser
// `${CHECKOUT_BASE}/session/<providerSubscriptionId>?tier=<tierId>`. This
// renders a bare "Complete payment" / "Cancel" page; "Complete payment"
// fires the same `subscription.activated` webhook a real provider would, then
// bounces the browser to the web app's reconciliation route.
function stubPage(title: string, links: Array<{ href: string; label: string }>): string {
  const body = links
    .map((l) => `<a href="${l.href}" style="display:block;margin:8px 0;font-size:18px">${l.label}</a>`)
    .join("");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${title}</title></head><body style="font-family:system-ui;padding:40px"><h1>${title}</h1>${body}</body></html>`;
}

app.get("/__e2e__/checkout/session/:providerSubscriptionId", async (request, reply) => {
  const { providerSubscriptionId } = request.params as { providerSubscriptionId: string };
  const q = new URLSearchParams({ sub: providerSubscriptionId });
  return reply.type("text/html").send(
    stubPage("Fake hosted checkout", [
      { href: `/api/__e2e__/checkout/complete?${q.toString()}&outcome=success`, label: "Complete payment" },
      { href: `/api/__e2e__/checkout/complete?${q.toString()}&outcome=cancel`, label: "Cancel" },
    ]),
  );
});

app.get("/__e2e__/checkout/complete", async (request, reply) => {
  const { sub, outcome } = request.query as { sub?: string; outcome?: string };
  if (outcome === "cancel") {
    return reply.redirect(`${env.PUBLIC_URL}/subscribe/cancel`);
  }
  if (sub) {
    const { rawBody, headers } = fakeWebhookDelivery("subscription.activated", sub);
    await processWebhookEvent(prisma, paymentProvider, rawBody, headers);
  }
  return reply.redirect(`${env.PUBLIC_URL}/subscribe/return`);
});

// --- Stub hosted payout onboarding ---
app.get("/__e2e__/payout-onboarding/onboarding/:providerAccountId", async (_request, reply) => {
  return reply.type("text/html").send(
    stubPage("Fake payout onboarding", [
      { href: `/api/__e2e__/payout-onboarding/complete`, label: "Finish onboarding" },
    ]),
  );
});

app.get("/__e2e__/payout-onboarding/complete", async (_request, reply) => {
  // The fake payout provider never transitions past PENDING (there's nothing
  // to transition it to — see FakePayoutProvider). Just bounce back.
  return reply.redirect(`${env.PUBLIC_URL}/creator/payouts`);
});

await app.listen({ port: env.PORT, host: env.HOST });
console.log(`[fake-api] listening on http://${env.HOST}:${env.PORT} (PUBLIC_URL=${env.PUBLIC_URL})`);
