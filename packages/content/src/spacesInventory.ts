import type { PrismaClient } from "@foryour-fans/database";
import { SpacesMigrator, type CreatorMigrationReport, type SpacesMigratorDeps } from "./spacesMigration.js";

/**
 * Spaces step 06: the no-write rollout inventory.
 *
 * Runs `SpacesMigrator.plan` (the same dry run `migrate:spaces` prints) in a
 * READ ONLY Postgres transaction, with no space store, OAuth session, object
 * storage or keys. It needs no Spaces flag, so an operator can run it
 * against production while Spaces stays refused there. Any write would be
 * rejected twice: by Postgres, and by the stub dependencies below.
 *
 * The output is counts per creator (DIDs, post classes, media count and
 * bytes, blocked reasons). Never bodies, hashes or fan identities.
 */
export interface RolloutInventoryOptions {
  /** Creators to inventory; omit to inventory every creator with a gated post. */
  creatorDids?: readonly string[];
  /** The cohort the plan would be checked against (ATPROTO_SPACES_CREATOR_DIDS). */
  cohort: readonly string[];
  /** Whether a creator's PDS host has been probed (ATPROTO_SPACES_SUPPORTED_HOSTS). */
  isSupportedHost(pdsUrl: string): boolean;
  /** Per-creator transaction timeout. Default 60 s. */
  timeoutMs?: number;
}

export interface RolloutInventory {
  creators: CreatorMigrationReport[];
  totals: {
    creators: number;
    eligible: number;
    legacyPosts: number;
    legacyMedia: { count: number; bytes: number };
    toCreate: number;
    blocked: Record<string, number>;
    pocPublicRepoPosts: number;
  };
}

const READ_ONLY = "spaces rollout inventory is read-only";

function refuse(): never {
  throw new Error(READ_ONLY);
}

const refusingDeps: Omit<SpacesMigratorDeps, "isEligible"> = {
  spaceStore: new Proxy({}, { get: () => refuse }) as SpacesMigratorDeps["spaceStore"],
  puller: new Proxy({}, { get: () => refuse }) as SpacesMigratorDeps["puller"],
  blobReader: new Proxy({}, { get: () => refuse }) as SpacesMigratorDeps["blobReader"],
  crypto: new Proxy({}, { get: () => refuse }) as SpacesMigratorDeps["crypto"],
  managingApp: "did:web:inventory.invalid#read_only",
  sourceApp: "foryour.fans",
  readMediaBytes: refuse,
  checkSession: refuse,
};

export async function inventoryForRollout(prisma: PrismaClient, options: RolloutInventoryOptions): Promise<RolloutInventory> {
  const dids =
    options.creatorDids ??
    (
      await prisma.creator.findMany({
        where: { posts: { some: { visibility: { not: "PUBLIC" }, deletedAt: null } } },
        select: { did: true },
        orderBy: { did: "asc" },
      })
    ).map((c) => c.did);

  const isEligible = (creator: { did: string; pdsUrl: string | null }) =>
    options.cohort.includes(creator.did) && creator.pdsUrl !== null && options.isSupportedHost(creator.pdsUrl);

  const creators: CreatorMigrationReport[] = [];
  for (const did of dids) {
    const [report] = await prisma.$transaction(
      async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        const migrator = new SpacesMigrator(tx as unknown as PrismaClient, { ...refusingDeps, isEligible });
        return migrator.plan([did]);
      },
      { timeout: options.timeoutMs ?? 60_000 },
    );
    creators.push(report!);
  }

  const totals: RolloutInventory["totals"] = {
    creators: creators.length,
    eligible: 0,
    legacyPosts: 0,
    legacyMedia: { count: 0, bytes: 0 },
    toCreate: 0,
    blocked: {},
    pocPublicRepoPosts: 0,
  };
  for (const r of creators) {
    if (r.skipped === "unknown-creator") continue;
    if (!r.skipped) totals.eligible += 1;
    totals.legacyPosts += r.posts.legacy;
    totals.pocPublicRepoPosts += r.posts["poc-public-repo"];
    totals.legacyMedia.count += r.legacyMedia.count;
    totals.legacyMedia.bytes += r.legacyMedia.bytes;
    totals.toCreate += r.plan.create;
    for (const [reason, n] of Object.entries(r.plan.blocked)) totals.blocked[reason] = (totals.blocked[reason] ?? 0) + n;
  }
  return { creators, totals };
}
