import "dotenv/config";
import { safeFetchWrap } from "@atproto-labs/fetch-node";
import {
  createLexAudienceSpaceStore,
  createLexSpaceBlobReader,
  createLexSpaceRepoPuller,
  createOAuthClient,
  creatorSpacesScope,
  isSupportedSpacesHost,
  OAUTH_REFRESH_LOCK_PREFIX,
} from "@foryour-fans/atproto";
import { createPrismaSessionStore, createRedisStateStore } from "@foryour-fans/auth";
import {
  SpacesMigrator,
  type CreatorMigrationReport,
  type CutoverReport,
  type RetireReport,
  type RollbackReport,
} from "@foryour-fans/content";
import { getPrismaClient } from "@foryour-fans/database";
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  generateContentKey,
  S3ObjectStorage,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { createRedisRequestLock, getRedisClient } from "@foryour-fans/shared";
import pino from "pino";
import { loadEnv } from "../config/env.js";
import { grantsCreatorSpaces } from "../routes/spacesCreator.js";

/**
 * Spaces step 04b: copy existing gated content into audience spaces
 * (docs/spaces-migration-rehearsal.md). Changes nothing fans see; cutover
 * is a separate step.
 *
 *   node dist/scripts/migrateToSpaces.js --creators did:plc:a,did:plc:b
 *       Dry run (the default): inventory and plan, no writes anywhere.
 *   ... --execute               provision, copy, remove stale copies, verify
 *   ... --execute --job <id>    record this run under an existing job id
 *   ... --retry-failed          also retry items that hit the attempt limit
 *   ... --cutover [--execute]   switch VERIFIED creators to their spaces
 *                               (fenced; without --execute: readiness only)
 *   ... --rollback [--execute]  back to the private legacy path; before
 *                               cutover, removes the staged copies (without
 *                               --execute: every check, no fence, no writes)
 *   ... --retire --retention-days N [--execute]
 *                               step 06f: after the rollback window, delete
 *                               the rollback snapshots (legacy bodies) and
 *                               mark the migration RETIRED. Needs the
 *                               creator's key vault to be current. Rollback
 *                               isn't offered afterwards.
 *
 * Creators must be named explicitly and be in the Spaces cohort
 * (ATPROTO_SPACES_CREATOR_DIDS) on a supported host. Refused unless
 * ATPROTO_SPACES_CONTENT_ENABLED, which production refuses. Prints a
 * sanitized JSON report: counts and IDs only, never bodies, hashes or
 * subscriber identities. Never deletes source data.
 */

const env = loadEnv();
const log = pino({ level: env.NODE_ENV === "test" ? "silent" : env.LOG_LEVEL }, pino.destination(2));

interface Args {
  creators: string[];
  execute: boolean;
  mode: "copy" | "cutover" | "rollback" | "retire";
  retentionDays?: number;
  jobId?: string;
  retryFailed: boolean;
}

function parseArgs(argv: string[]): Args {
  const args: Args = { creators: [], execute: false, retryFailed: false, mode: "copy" };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--execute") args.execute = true;
    else if (a === "--retry-failed") args.retryFailed = true;
    else if (a === "--cutover" || a === "--rollback" || a === "--retire") {
      if (args.mode !== "copy") throw new Error("Choose one of --cutover, --rollback and --retire");
      args.mode = a === "--cutover" ? "cutover" : a === "--rollback" ? "rollback" : "retire";
    }
    else if (a === "--retention-days") args.retentionDays = Number(argv[++i]);
    else if (a === "--creators") args.creators = (argv[++i] ?? "").split(",").map((s) => s.trim()).filter(Boolean);
    else if (a === "--job") args.jobId = argv[++i];
    else throw new Error(`Unknown argument: ${a}`);
  }
  if (args.creators.length === 0) throw new Error("Name the creators to migrate: --creators did:plc:...,did:plc:...");
  if (args.mode === "retire" && !(Number.isFinite(args.retentionDays) && args.retentionDays! >= 1)) {
    // No default: the rollback window is an owner decision (docs/spaces-rollout.md).
    throw new Error("--retire needs --retention-days N (at least 1), the agreed rollback window");
  }
  const outside = args.creators.filter((d) => !env.ATPROTO_SPACES_CREATOR_DIDS.includes(d));
  if (outside.length > 0) throw new Error(`Not in ATPROTO_SPACES_CREATOR_DIDS: ${outside.join(", ")}`);
  return args;
}

if (!env.ATPROTO_SPACES_CONTENT_ENABLED) {
  log.error("ATPROTO_SPACES_CONTENT_ENABLED is off; refusing to migrate content into spaces");
  process.exit(1);
}
let args: Args;
try {
  args = parseArgs(process.argv.slice(2));
} catch (error) {
  log.error(error instanceof Error ? error.message : String(error));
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
const objectStorage = new S3ObjectStorage({
  endpoint: env.S3_ENDPOINT,
  region: env.S3_REGION,
  accessKeyId: env.S3_ACCESS_KEY_ID,
  secretAccessKey: env.S3_SECRET_ACCESS_KEY,
  bucket: env.S3_BUCKET,
  forcePathStyle: env.S3_FORCE_PATH_STYLE,
});
const wrapSecret = env.CONTENT_KEY_WRAP_SECRET!;
const readerOptions = {
  getAgent: (did: string) => oauthClient.restore(did),
  fetch: safeFetchWrap({ responseMaxSize: 32 * 1024 * 1024, allowImplicitRedirect: true }) as typeof globalThis.fetch,
};

const migrator = new SpacesMigrator(prisma, {
  spaceStore: createLexAudienceSpaceStore((did) => oauthClient.restore(did)),
  puller: createLexSpaceRepoPuller(readerOptions),
  blobReader: createLexSpaceBlobReader(readerOptions),
  crypto: {
    generateContentKey,
    encryptText: (text, key) => encryptText(text, key),
    encryptBytes,
    wrapKey: (key) => wrapContentKey(key, wrapSecret),
    unwrapKey: (wrapped) => unwrapContentKey(wrapped, wrapSecret),
    decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
    decryptBytes: (payload, key) => decryptBytes(payload as Parameters<typeof decryptBytes>[0], key),
  },
  managingApp: env.ATPROTO_SPACES_MANAGING_APP!,
  sourceApp: "foryour.fans",
  readMediaBytes: (key) => objectStorage.getObjectBytes({ key }),
  isEligible: ({ did, pdsUrl }) =>
    env.ATPROTO_SPACES_CREATOR_DIDS.includes(did) &&
    pdsUrl !== null &&
    isSupportedSpacesHost(pdsUrl, env.ATPROTO_SPACES_SUPPORTED_HOSTS),
  checkSession: async (did) => {
    const session = await oauthClient.restore(did);
    // The creator must have granted the space permission (step 05b re-consent).
    if (!grantsCreatorSpaces((await session.getTokenInfo(false)).scope)) {
      throw new Error("the creator hasn't granted the space permission");
    }
  },
  log: (level, message, context) => log[level](context, message),
});

async function main(): Promise<number> {
  if (args.mode === "retire") return retireMode();
  if (args.mode !== "copy") return switchMode(args.mode);
  if (!args.execute) {
    const reports = await migrator.plan(args.creators);
    print({ mode: "dry-run", reports });
    return 0;
  }
  const options = { creators: args.creators, retryFailed: args.retryFailed };
  const job = args.jobId
    ? await prisma.spacesMigrationJob.update({
        where: { id: args.jobId },
        data: { status: "RUNNING", finishedAt: null, error: null },
      })
    : await prisma.spacesMigrationJob.create({
        data: { creatorDids: args.creators, options, status: "RUNNING" },
      });
  log.info({ jobId: job.id, creators: args.creators.length }, "space migration run started");
  try {
    const reports = await migrator.run({ creatorDids: args.creators, jobId: job.id, retryFailed: args.retryFailed });
    const failed = reports.some((r) => r.error);
    await prisma.spacesMigrationJob.update({
      where: { id: job.id },
      data: { status: failed ? "FAILED" : "FINISHED", summary: reports as object[], finishedAt: new Date() },
    });
    print({ mode: "execute", jobId: job.id, reports });
    return failed ? 2 : 0;
  } catch (error) {
    await prisma.spacesMigrationJob.update({
      where: { id: job.id },
      data: { status: "FAILED", error: error instanceof Error ? error.message : String(error), finishedAt: new Date() },
    });
    throw error;
  }
}

/** Cutover or rollback, creator by creator; a dry run unless --execute. */
async function switchMode(mode: "cutover" | "rollback"): Promise<number> {
  const dryRun = !args.execute;
  const job = dryRun
    ? null
    : await prisma.spacesMigrationJob.create({
        data: { creatorDids: args.creators, options: { mode }, status: "RUNNING" },
      });
  const jobId = job?.id ?? "00000000-0000-0000-0000-000000000000";
  const reports: Array<CutoverReport | RollbackReport> = [];
  for (const did of args.creators) {
    reports.push(mode === "cutover" ? await migrator.cutover(did, { jobId, dryRun }) : await migrator.rollback(did, { jobId, dryRun }));
  }
  const ok = reports.every((r) => r.outcome === (dryRun ? "ready" : mode === "cutover" ? "cut-over" : "rolled-back"));
  if (job) {
    await prisma.spacesMigrationJob.update({
      where: { id: job.id },
      data: { status: ok ? "FINISHED" : "FAILED", summary: reports as object[], finishedAt: new Date() },
    });
  }
  print({ mode: dryRun ? `${mode}-dry-run` : mode, ...(job ? { jobId: job.id } : {}), reports });
  return ok ? 0 : 2;
}

/** Step 06f retirement, creator by creator; a dry run unless --execute. */
async function retireMode(): Promise<number> {
  const dryRun = !args.execute;
  const retentionMs = args.retentionDays! * 24 * 60 * 60 * 1000;
  const reports: RetireReport[] = [];
  for (const did of args.creators) reports.push(await migrator.retire(did, { retentionMs, dryRun }));
  print({ mode: dryRun ? "retire-dry-run" : "retire", reports });
  return reports.every((r) => r.outcome === (dryRun ? "ready" : "retired")) ? 0 : 2;
}

function print(output: { mode: string; jobId?: string; reports: Array<CreatorMigrationReport | CutoverReport | RollbackReport | RetireReport> }): void {
  process.stdout.write(`${JSON.stringify(output, null, 2)}\n`);
}

let code = 1;
try {
  code = await main();
} catch (error) {
  log.error({ err: error }, "space migration failed");
} finally {
  await prisma.$disconnect();
  redis.disconnect();
}
process.exit(code);
