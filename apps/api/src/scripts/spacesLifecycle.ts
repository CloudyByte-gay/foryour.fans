import "dotenv/config";
import {
  createLexAudienceSpaceAdmin,
  createOAuthClient,
  creatorSpacesScope,
  OAUTH_REFRESH_LOCK_PREFIX,
} from "@foryour-fans/atproto";
import { createPrismaSessionStore, createRedisStateStore } from "@foryour-fans/auth";
import { SpaceLifecycle } from "@foryour-fans/content";
import { getPrismaClient } from "@foryour-fans/database";
import { createRedisRequestLock, getRedisClient } from "@foryour-fans/shared";
import pino from "pino";
import { loadEnv } from "../config/env.js";

/**
 * Spaces step 06c: report and repair audience space lifecycle issues
 * (docs/spaces-implementation.md, "Space lifecycle").
 *
 *   node dist/scripts/spacesLifecycle.js --creators did:plc:a,...
 *       Report (the default): each space's status and open issue as the sync
 *       worker last recorded it, plus orphaned spaces on the PDS. No writes.
 *   ... --restore-policy at:space/... [--execute]
 *       Put back the managedspace policy naming us (policy drift).
 *   ... --delete-orphans [--execute]
 *       Delete orphaned spaces the creator never wrote to.
 *   ... --confirm-deleted at:space/... [--execute]
 *       The PDS no longer finds this space and you have established it is
 *       gone (not a host move): re-check, then drop our copy of it.
 *
 * The sync worker drops a copy by itself only on a definitive SpaceDeleted. Refused
 * unless ATPROTO_SPACES_CONTENT_ENABLED, which production refuses. Prints
 * JSON: space URIs, statuses and counts, never content.
 */

const env = loadEnv();
const log = pino({ level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL }, pino.destination(2));

if (!env.ATPROTO_SPACES_CONTENT_ENABLED) {
  log.error("ATPROTO_SPACES_CONTENT_ENABLED is off; nothing to manage");
  process.exit(1);
}

const argv = process.argv.slice(2);
let creators: string[] = [];
let restore: string | undefined;
let confirmGone: string | undefined;
let deleteOrphans = false;
let execute = false;
for (let i = 0; i < argv.length; i++) {
  const a = argv[i];
  if (a === "--creators") creators = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
  else if (a === "--restore-policy") restore = argv[++i];
  else if (a === "--confirm-deleted") confirmGone = argv[++i];
  else if (a === "--delete-orphans") deleteOrphans = true;
  else if (a === "--execute") execute = true;
  else {
    log.error(`Unknown argument: ${a}`);
    process.exit(1);
  }
}
if (!restore && !confirmGone && creators.length === 0) {
  log.error("Name the creators: --creators did:plc:...");
  process.exit(1);
}
const outside = creators.filter((d) => !env.ATPROTO_SPACES_CREATOR_DIDS.includes(d));
if (outside.length > 0) {
  log.error(`Not in ATPROTO_SPACES_CREATOR_DIDS: ${outside.join(", ")}`);
  process.exit(1);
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
const lifecycle = new SpaceLifecycle(prisma, {
  admin: createLexAudienceSpaceAdmin((did) => oauthClient.restore(did)),
  managingApp: env.ATPROTO_SPACES_MANAGING_APP!,
  confirmMs: env.ATPROTO_SPACES_DELETE_CONFIRM_SECONDS * 1000,
  log: (level, message, context) => log[level](context, message),
});

try {
  let output: unknown;
  const target = restore ?? confirmGone;
  if (target) {
    const space = await prisma.audienceSpace.findUnique({ where: { spaceUri: target } });
    if (!space || !env.ATPROTO_SPACES_CREATOR_DIDS.includes(space.authorityDid)) {
      throw new Error("Unknown space, or its creator is not in ATPROTO_SPACES_CREATOR_DIDS");
    }
    output = restore
      ? { mode: "restore-policy", execute, result: await lifecycle.restorePolicy(target, { execute }) }
      : { mode: "confirm-deleted", execute, result: await lifecycle.confirmDeleted(target, { execute }) };
  } else if (deleteOrphans) {
    output = { mode: "delete-orphans", execute, orphans: await lifecycle.deleteOrphans(creators, { execute }) };
  } else {
    const spaces = await prisma.audienceSpace.findMany({
      where: { authorityDid: { in: creators } },
      select: {
        spaceUri: true,
        authorityDid: true,
        audience: true,
        status: true,
        lifecycleIssue: true,
        lifecycleIssueSince: true,
        lifecycleCheckedAt: true,
      },
      orderBy: { createdAt: "asc" },
    });
    output = { mode: "report", spaces, orphans: await lifecycle.findOrphans(creators) };
  }
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
} catch (error) {
  log.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
  redis.disconnect();
}
