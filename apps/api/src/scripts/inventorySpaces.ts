import "dotenv/config";
import { isSupportedSpacesHost } from "@foryour-fans/atproto";
import { inventoryForRollout } from "@foryour-fans/content";
import { getPrismaClient } from "@foryour-fans/database";

/**
 * Spaces step 06: the no-write rollout inventory (docs/spaces-rollout.md).
 *
 *   node dist/scripts/inventorySpaces.js [--creators did:plc:a,did:plc:b]
 *       [--cohort did:plc:a,...] [--hosts pds.example.com,...]
 *
 * Prints the `migrate:spaces` dry-run plan as JSON (counts and DIDs only)
 * for the named creators, or for every creator with a live gated post.
 * Unlike `migrate:spaces` it needs no Spaces flag, no OAuth, Redis, object
 * storage or key secret, and it deliberately skips `loadEnv()` (which
 * production refuses while no real payment provider exists): it reads only
 * DATABASE_URL. Every query runs in a READ ONLY transaction.
 *
 * `--cohort` and `--hosts` default to ATPROTO_SPACES_CREATOR_DIDS and
 * ATPROTO_SPACES_SUPPORTED_HOSTS; they only decide what is reported as
 * eligible.
 */

function csv(value: string | undefined): string[] {
  return (value ?? "").split(",").map((s) => s.trim()).filter(Boolean);
}

const args = process.argv.slice(2);
const opts: { creators?: string[]; cohort: string[]; hosts: string[] } = {
  cohort: csv(process.env.ATPROTO_SPACES_CREATOR_DIDS),
  hosts: csv(process.env.ATPROTO_SPACES_SUPPORTED_HOSTS),
};
for (let i = 0; i < args.length; i++) {
  const a = args[i];
  if (a === "--creators") opts.creators = csv(args[++i]);
  else if (a === "--cohort") opts.cohort = csv(args[++i]);
  else if (a === "--hosts") opts.hosts = csv(args[++i]);
  else {
    process.stderr.write(`Unknown argument: ${a}\n`);
    process.exit(1);
  }
}
if (!process.env.DATABASE_URL) {
  process.stderr.write("DATABASE_URL is required\n");
  process.exit(1);
}

const prisma = getPrismaClient();
try {
  const inventory = await inventoryForRollout(prisma, {
    creatorDids: opts.creators,
    cohort: opts.cohort,
    isSupportedHost: (url) => isSupportedSpacesHost(url, opts.hosts),
  });
  process.stdout.write(`${JSON.stringify({ generatedAt: new Date().toISOString(), ...inventory }, null, 2)}\n`);
} catch (error) {
  process.stderr.write(`inventory failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 1;
} finally {
  await prisma.$disconnect();
}
