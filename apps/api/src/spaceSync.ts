import "dotenv/config";
import { safeFetchWrap } from "@atproto-labs/fetch-node";
import {
  createLexAudienceSpaceAdmin,
  createLexKeyVaultStore,
  createLexSpaceRepoPuller,
  createOAuthClient,
  creatorSpacesScope,
  isSupportedSpacesHost,
  OAUTH_REFRESH_LOCK_PREFIX,
} from "@foryour-fans/atproto";
import { createPrismaSessionStore, createRedisStateStore } from "@foryour-fans/auth";
import { AudienceSpaceSyncer, CreatorKeyVault, SpaceLifecycle } from "@foryour-fans/content";
import { unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import { getPrismaClient } from "@foryour-fans/database";
import { createRedisRequestLock, getRedisClient } from "@foryour-fans/shared";
import pino from "pino";
import { loadEnv } from "./config/env.js";

/**
 * Spaces step 03c: the private sync worker (docs/spaces-implementation.md).
 * A separate process, like ingest.ts and for the same reason: one consumer,
 * not one per HTTP replica. `node dist/spaceSync.js` (or `pnpm dev:space-sync`).
 *
 *   --once   run one pass and exit
 *   --full   re-read every repo in full and re-apply every record (rebuild)
 *
 * Each pass first checks every space's lifecycle (step 06c): a space its
 * authority deleted, confirmed after ATPROTO_SPACES_DELETE_CONFIRM_SECONDS,
 * has our copy dropped; SpaceNotFound and policy drift are only flagged
 * (`pnpm spaces:lifecycle` reports and repairs them).
 *
 * Then, for creators who set up a key vault, it seals any content key the
 * vault lacks and drops copies of keys we no longer hold.
 *
 * Does nothing unless ATPROTO_SPACES_CONTENT_ENABLED, which production
 * refuses. Syncs only the cohort (ATPROTO_SPACES_CREATOR_DIDS) on supported
 * hosts, reading each space with its creator's own OAuth session.
 */

const env = loadEnv();
const log = pino({ level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL });
const args = new Set(process.argv.slice(2));
const once = args.has("--once");
const full = args.has("--full");

if (!env.ATPROTO_SPACES_CONTENT_ENABLED) {
  log.info("ATPROTO_SPACES_CONTENT_ENABLED is off; the space sync worker has nothing to do");
  process.exit(0);
}

const prisma = getPrismaClient();
const redis = getRedisClient(env.REDIS_URL);
const oauthClient = await createOAuthClient({
  config: {
    publicUrl: env.PUBLIC_URL,
    mode: env.ATPROTO_OAUTH_MODE,
    privateKeyPem: env.ATPROTO_OAUTH_PRIVATE_KEY,
    additionalScopes: [creatorSpacesScope()],
  },
  stateStore: createRedisStateStore(redis),
  sessionStore: createPrismaSessionStore(prisma),
  requestLock: createRedisRequestLock(redis, { keyPrefix: OAUTH_REFRESH_LOCK_PREFIX }),
});

const syncer = new AudienceSpaceSyncer(prisma, {
  puller: createLexSpaceRepoPuller({
    getAgent: (did) => oauthClient.restore(did),
    // DID documents name the hosts we fetch from: refuse private and
    // loopback addresses. A full repo can exceed the 512 kB default cap.
    fetch: safeFetchWrap({ responseMaxSize: 32 * 1024 * 1024, allowImplicitRedirect: true }) as typeof globalThis.fetch,
  }),
  graceMs: env.ATPROTO_SPACES_SYNC_GRACE_SECONDS * 1000,
  log: (level, message, context) => log[level](context, message),
});

const lifecycle = new SpaceLifecycle(prisma, {
  admin: createLexAudienceSpaceAdmin((did) => oauthClient.restore(did)),
  managingApp: env.ATPROTO_SPACES_MANAGING_APP!,
  confirmMs: env.ATPROTO_SPACES_DELETE_CONFIRM_SECONDS * 1000,
  log: (level, message, context) => log[level](context, message),
});

const keyVault = new CreatorKeyVault(prisma, {
  store: createLexKeyVaultStore((did) => oauthClient.restore(did)),
  unwrapKey: (wrapped) => unwrapContentKey(wrapped, env.CONTENT_KEY_WRAP_SECRET!),
  wrapKey: (key) => wrapContentKey(key, env.CONTENT_KEY_WRAP_SECRET!),
  log: (level, message, context) => log[level](context, message),
});

/** The cohort creators whose PDS host we have probed. */
async function eligibleCreatorDids(): Promise<string[]> {
  if (env.ATPROTO_SPACES_CREATOR_DIDS.length === 0) return [];
  const creators = await prisma.creator.findMany({
    where: { did: { in: env.ATPROTO_SPACES_CREATOR_DIDS } },
    select: { did: true, pdsUrl: true },
  });
  return creators
    .filter((c) => c.pdsUrl && isSupportedSpacesHost(c.pdsUrl, env.ATPROTO_SPACES_SUPPORTED_HOSTS))
    .map((c) => c.did);
}

async function pass(): Promise<void> {
  const creatorDids = await eligibleCreatorDids();
  // Lifecycle first, so a space whose copy was just dropped isn't pulled.
  const checks = await lifecycle.checkAll({ creatorDids });
  const issues = checks.filter((c) => c.outcome !== "ok");
  if (issues.length > 0) {
    log.warn({ issues: issues.map((c) => ({ outcome: c.outcome, error: c.error })) }, "space lifecycle issues");
  }
  const results = await syncer.syncAll({ creatorDids, full });
  const vaultCreators = await prisma.creator.findMany({
    where: { did: { in: creatorDids }, keyVaultPublicKey: { not: null } },
    select: { id: true },
  });
  let vaultWritten = 0;
  let vaultFailed = 0;
  for (const c of vaultCreators) {
    try {
      const r = await keyVault.sync(c.id, { prune: true });
      vaultWritten += r.written;
      vaultFailed += r.failed;
    } catch (error) {
      vaultFailed++;
      log.warn({ err: error }, "key vault sync failed for a creator");
    }
  }
  const failed = results.filter((r) => !r.ok);
  log.info(
    {
      spaces: results.length,
      failed: failed.length,
      applied: results.reduce((n, r) => n + r.applied, 0),
      pending: results.reduce((n, r) => n + r.pending, 0),
      skipped: results.reduce((n, r) => n + r.skipped, 0),
      vaultWritten,
      vaultFailed,
      full,
    },
    "space sync pass finished",
  );
}

let stopping = false;
let timer: NodeJS.Timeout | undefined;

async function shutdown(signal: string, code = 0): Promise<void> {
  log.info({ signal }, "shutting down");
  stopping = true;
  clearTimeout(timer);
  try {
    await prisma.$disconnect();
    redis.disconnect();
  } finally {
    process.exit(code);
  }
}

process.on("SIGTERM", () => void shutdown("SIGTERM"));
process.on("SIGINT", () => void shutdown("SIGINT"));

async function loop(): Promise<void> {
  try {
    await pass();
  } catch (error) {
    log.error({ err: error }, "space sync pass failed");
  }
  if (once) return shutdown("--once");
  if (!stopping) timer = setTimeout(() => void loop(), env.ATPROTO_SPACES_SYNC_INTERVAL_SECONDS * 1000);
}

log.info(
  { intervalSeconds: env.ATPROTO_SPACES_SYNC_INTERVAL_SECONDS, graceSeconds: env.ATPROTO_SPACES_SYNC_GRACE_SECONDS, once, full },
  "starting space sync worker",
);
await loop();
