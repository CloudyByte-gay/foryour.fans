import "dotenv/config";
import {
  createLexAudienceSpaceStore,
  createOAuthClient,
  createSigningKeyResolver,
  createLexKeyVaultStore,
  creatorSpacesScope,
  deleteRecord,
  fetchProfile,
  getRecord,
  isSupportedSpacesHost,
  listRecords,
  putRecord,
  resolveHandle,
  type DeleteAtRecord,
  type ListAtRecords,
  type PublishAtRecord,
  type ReadAtRecord,
  type ResolveHandleToDid,
  OAUTH_REFRESH_LOCK_PREFIX,
} from "@foryour-fans/atproto";
import { createPrismaSessionStore, createRedisStateStore } from "@foryour-fans/auth";
import {
  AtprotoSpacesContentRepository,
  CreatorKeyVault,
  SpacePostBodies,
  spacesRoutingFor,
  CreatorOwnedContentRepository,
  LikeService,
  PrivateContentRepository,
  type ContentRepository,
} from "@foryour-fans/content";
import { getPrismaClient } from "@foryour-fans/database";
import {
  decryptText,
  encryptBytes,
  generateContentKey,
  encryptText,
  PassthroughMediaProcessor,
  S3ObjectStorage,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { PassthroughContentClassifier } from "@foryour-fans/moderation";
import { createRedisRequestLock, getRedisClient } from "@foryour-fans/shared";
import { FakePaymentProvider, FakePayoutProvider, KeyGrantService } from "@foryour-fans/subscriptions";
import { buildApp } from "./app.js";
import { loadEnv } from "./config/env.js";

const env = loadEnv();
const prisma = getPrismaClient();
const redis = getRedisClient(env.REDIS_URL);

const oauthClient = await createOAuthClient({
  config: {
    publicUrl: env.PUBLIC_URL,
    mode: env.ATPROTO_OAUTH_MODE,
    privateKeyPem: env.ATPROTO_OAUTH_PRIVATE_KEY,
    // Spaces step 02: declare (not request) the creator `space:` scope so a
    // creator re-consent can ask for it. Off → metadata unchanged.
    additionalScopes: env.ATPROTO_SPACES_ENABLED ? [creatorSpacesScope()] : [],
  },
  stateStore: createRedisStateStore(redis),
  sessionStore: createPrismaSessionStore(prisma),
  requestLock: createRedisRequestLock(redis, { keyPrefix: OAUTH_REFRESH_LOCK_PREFIX }),
});

const publishAtRecord: PublishAtRecord = async (did, params) => {
  const session = await oauthClient.restore(did);
  return putRecord(session, params);
};

const deleteAtRecord: DeleteAtRecord = async (did, params) => {
  const session = await oauthClient.restore(did);
  return deleteRecord(session, params);
};

const readAtRecord: ReadAtRecord = async (did, params) => {
  const session = await oauthClient.restore(did);
  return getRecord(session, params);
};

const listAtRecords: ListAtRecords = async (did, params) => {
  const session = await oauthClient.restore(did);
  return listRecords(session, params);
};

// Driven by env.PAYMENT_PROVIDER/PAYOUT_PROVIDER (Phase 15), not an
// unconditional `new Fake*Provider()` — `loadEnv` already refuses to boot
// with either set to "fake" under NODE_ENV=production (see config/env.ts),
// so by the time this line runs, a fake provider here is only ever possible
// in development/test. `"fake"` is the only value the enum accepts today
// because no real processor has been chosen — see prompts/full.md's Phase 6
// note — so this switch has exactly one real branch; it exists so adding a
// real provider later is a one-place change here, not a search for every
// `new FakePaymentProvider()` call site.
const paymentProvider = (() => {
  switch (env.PAYMENT_PROVIDER) {
    case "fake":
      return new FakePaymentProvider();
  }
})();
const payoutProvider = (() => {
  switch (env.PAYOUT_PROVIDER) {
    case "fake":
      return new FakePayoutProvider();
  }
})();
// Phase 14 — the only ContentClassifier implementation that exists; see
// @foryour-fans/moderation's classifiers/types.ts.
const classifier = new PassthroughContentClassifier();

// Content repository selection (prompts/creator-owned-pds.md). Default:
// PrivateContentRepository (Phases 1–10 behaviour, Postgres-authoritative).
// With CREATOR_OWNED_PDS_ENABLED: CreatorOwnedContentRepository — public
// posts dual-publish to the creator's own PDS and Postgres is a rebuildable
// cache. Gated content only leaves Postgres when
// CREATOR_OWNED_GATED_CONTENT_ENABLED is also set (see docs/creator-owned-pds.md
// for why that stays off by default). ATPROTO_SPACES_ENABLED does not change
// this selection on its own: Spaces step 02 adds only the managing-app access
// endpoint (routes/spaces.ts). ATPROTO_SPACES_CONTENT_ENABLED (step 03) swaps
// in AtprotoSpacesContentRepository, which stores the opt-in cohort's gated
// posts in their audience space (docs/spaces-implementation.md). Since step
// 06a it needs the content crypto and key grant but not
// CREATOR_OWNED_GATED_CONTENT_ENABLED: the public-repo PoC stays off.
const gatedEnabled = env.CREATOR_OWNED_GATED_CONTENT_ENABLED;
const spacesContentEnabled = env.ATPROTO_SPACES_CONTENT_ENABLED;
const contentCrypto = gatedEnabled || spacesContentEnabled
  ? {
      generateContentKey,
      encryptText: (text: string, key: Buffer) => encryptText(text, key),
      wrapKey: (key: Buffer) => wrapContentKey(key, env.CONTENT_KEY_WRAP_SECRET!),
      encryptBytes,
    }
  : null;

// Resolves an `@handle` in public post text to a DID for a Bluesky mention
// facet (prompts/bluesky-public-posts.md). Bidirectionally verified via
// resolveHandle; an unresolvable handle just stays plain text.
const resolveHandleToDid: ResolveHandleToDid = async (handle) => {
  try {
    return (await resolveHandle(handle)).did;
  } catch {
    return null;
  }
};

const creatorOwnedDeps = {
  publishAtRecord,
  deleteAtRecord,
  readAtRecord,
  listAtRecords,
  crypto: contentCrypto,
  resolveHandleToDid,
  config: { sourceApp: "foryour.fans", gatedContentEnabled: gatedEnabled },
};
const spacesCreatorDids = new Set(env.ATPROTO_SPACES_CREATOR_DIDS);
// Creator key vault: a sealed copy of each content key in the creator's own
// account (docs/creator-key-recovery.md). Only with Spaces content.
const keyVault = spacesContentEnabled
  ? new CreatorKeyVault(prisma, {
      store: createLexKeyVaultStore((did) => oauthClient.restore(did)),
      unwrapKey: (wrapped) => unwrapContentKey(wrapped, env.CONTENT_KEY_WRAP_SECRET!),
      wrapKey: (key: Buffer) => wrapContentKey(key, env.CONTENT_KEY_WRAP_SECRET!),
    })
  : undefined;
const contentRepository: ContentRepository = spacesContentEnabled
  ? new AtprotoSpacesContentRepository(prisma, {
      ...creatorOwnedDeps,
      spaceStore: createLexAudienceSpaceStore((did) => oauthClient.restore(did)),
      managingApp: env.ATPROTO_SPACES_MANAGING_APP!,
      // Cohort and probed host, then the creator's persisted migration
      // state (step 04c): a migration in progress or rolled back keeps new
      // gated posts private until cutover.
      isSpacesCreator: async ({ id, did, pdsUrl }) =>
        spacesCreatorDids.has(did) &&
        pdsUrl !== null &&
        isSupportedSpacesHost(pdsUrl, env.ATPROTO_SPACES_SUPPORTED_HOSTS) &&
        (await spacesRoutingFor(prisma, id)) !== "private",
      // objectStorage is declared below; only called at request time.
      readMediaBytes: (key) => objectStorage.getObjectBytes({ key }),
      // Copy new keys into a set-up vault right away; the worker catches up.
      onContentKeysChanged: async (creatorId) => {
        const c = await prisma.creator.findUnique({ where: { id: creatorId }, select: { keyVaultPublicKey: true } });
        if (c?.keyVaultPublicKey) await keyVault!.sync(creatorId);
      },
    })
  : env.CREATOR_OWNED_PDS_ENABLED
    ? new CreatorOwnedContentRepository(prisma, creatorOwnedDeps)
    : new PrivateContentRepository(prisma, publishAtRecord, deleteAtRecord);

const keyGrantService = gatedEnabled || spacesContentEnabled
  ? new KeyGrantService(prisma, (wrapped) => unwrapContentKey(wrapped, env.CONTENT_KEY_WRAP_SECRET!))
  : undefined;

// Spaces step 05: space posts keep only ciphertext locally; routes decrypt
// it for viewers who passed the entitlement check (same key custody as the
// key grant above).
const spacePostBodies = spacesContentEnabled
  ? new SpacePostBodies(prisma, {
      unwrapKey: (wrapped) => unwrapContentKey(wrapped, env.CONTENT_KEY_WRAP_SECRET!),
      decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
    })
  : undefined;

// Bluesky-style AT-backed likes. With CREATOR_OWNED_PDS_ENABLED, a like on a
// post that has a canonical fans.foryour.post record is written to the LIKER's
// own repo (and paired with an app.bsky.feed.like for a PUBLIC post); without
// it, likes stay Postgres-only exactly as in Phase 12. See
// packages/content/src/likeService.ts.
const likeService = new LikeService(prisma, {
  publishAtRecord,
  deleteAtRecord,
  readAtRecord,
  atEnabled: env.CREATOR_OWNED_PDS_ENABLED,
});

// The real Phase 8 implementations — see packages/media. S3ObjectStorage
// speaks the S3 API itself (via @aws-sdk/client-s3), not a MinIO-specific
// SDK, so it's expected to work unmodified against Cloudflare R2 or GCS's
// S3-compatible endpoint in production; only the S3_* env vars change.
const objectStorage = new S3ObjectStorage({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  bucket: env.S3_BUCKET,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
});
const mediaProcessor = new PassthroughMediaProcessor();

const app = buildApp({
  env,
  checkDatabaseConnection: async () => {
    await prisma.$queryRaw`SELECT 1`;
  },
  // Phase 15 — Redis is as real a dependency as Postgres (sessions, OAuth
  // state, rate-limit counters); see routes/ready.ts.
  checkRedisConnection: async () => {
    await redis.ping();
  },
  redis,
  prisma,
  oauthClient,
  fetchProfile,
  publishAtRecord,
  deleteAtRecord,
  paymentProvider,
  payoutProvider,
  contentRepository,
  likeService,
  objectStorage,
  mediaProcessor,
  keyGrantService,
  spacePostBodies,
  keyVault,
  classifier,
  resolveSpaceSigningKey: env.ATPROTO_SPACES_ENABLED ? createSigningKeyResolver() : undefined,
});

async function start(): Promise<void> {
  try {
    await app.listen({ port: env.PORT, host: env.HOST });
  } catch (error) {
    app.log.error(error);
    process.exit(1);
  }
}

async function shutdown(signal: string): Promise<void> {
  app.log.info({ signal }, "shutting down");
  try {
    await app.close();
    await prisma.$disconnect();
    redis.disconnect();
    process.exit(0);
  } catch (error) {
    app.log.error(error, "error during shutdown");
    process.exit(1);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

void start();
