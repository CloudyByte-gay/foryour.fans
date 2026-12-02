import type { AudienceSpaceAdmin } from "@foryour-fans/atproto";
import { Prisma, type AudienceSpace, type PrismaClient } from "@foryour-fans/database";

/**
 * Spaces step 06c: what happens to an audience space after it is created
 * (docs/spaces-implementation.md, "Space lifecycle").
 *
 * Each check asks the authority's PDS for the space (`getSpace`, through
 * the creator's session) and records the answer on the `AudienceSpace` row:
 *
 * - **Deleted** (`SpaceDeleted`). `@atproto/lex-space` says a sync service
 *   must drop its copy. One answer could be a host fault, so the first one
 *   only records the issue. If the space is still deleted `confirmMs` later,
 *   we drop our copy the same way the sync worker treats a deleted record:
 *   its posts are soft-deleted (body cache cleared), its post and media keys
 *   deleted, its media's space pointers cleared, the sync state removed and
 *   the space marked DELETED. That frees the audience slot, so the creator's
 *   next gated post creates a new space, and `checkAccess` denies the old URI.
 *   Rows are soft-deleted, never erased; app object storage is untouched.
 * - **Not found** (`SpaceNotFound`). Flagged only. On the reference PDS
 *   0.6.1 this is what `getSpace` answers for a space its authority deleted
 *   (`SpaceDeleted` only comes from a notification registration, which we
 *   don't make yet), but also for a space missing after the creator moved
 *   to another PDS. Nothing is dropped automatically on an ambiguous answer:
 *   an operator who has established the space is really gone runs
 *   `confirmDeleted`, which re-checks and then drops our copy as above.
 * - **Policy drift**: not managedspace, a different `managingApp`, or a
 *   published policy. Flagged only: the creator may have changed it on
 *   purpose. An operator can put our policy back with `restorePolicy`.
 *
 * A check that throws anything else records nothing but `lifecycleCheckedAt`.
 * Transient failures never imply deletion.
 *
 * Orphans: a space created on the PDS whose row insert then failed. Listed by
 * `findOrphans`. `deleteOrphans` removes only those the authority never wrote
 * to (no repo in the space), and only when asked.
 */
export interface SpaceLifecycleDeps {
  admin: AudienceSpaceAdmin;
  /** Our `did#serviceId` (ATPROTO_SPACES_MANAGING_APP). */
  managingApp: string;
  /** How long `SpaceDeleted` must persist before our copy is dropped. */
  confirmMs: number;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, context: Record<string, unknown>) => void;
}

export type SpaceLifecycleOutcome =
  | "ok"
  | "deleted-unconfirmed"
  | "dropped"
  | "not-found"
  | "policy-drift"
  | "policy-type"
  | "error";

export interface SpaceLifecycleResult {
  spaceUri: string;
  outcome: SpaceLifecycleOutcome;
  /** For "dropped": what our copy lost. */
  dropped?: { posts: number; media: number; keys: number };
  error?: string;
}

export interface OrphanSpace {
  creatorDid: string;
  spaceUri: string;
  /** False: never written to, safe to delete. */
  hasRepo: boolean;
  deleted?: boolean;
}

export class SpaceLifecycle {
  private readonly now: () => Date;
  private readonly log: NonNullable<SpaceLifecycleDeps["log"]>;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: SpaceLifecycleDeps,
  ) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  /** Checks every ACTIVE space, optionally only those of `creatorDids`. */
  async checkAll(options: { creatorDids?: readonly string[] } = {}): Promise<SpaceLifecycleResult[]> {
    const spaces = await this.prisma.audienceSpace.findMany({
      where: {
        status: "ACTIVE",
        ...(options.creatorDids ? { authorityDid: { in: [...options.creatorDids] } } : {}),
      },
      orderBy: { createdAt: "asc" },
    });
    const results: SpaceLifecycleResult[] = [];
    for (const space of spaces) results.push(await this.checkSpace(space));
    return results;
  }

  async checkSpace(space: AudienceSpace): Promise<SpaceLifecycleResult> {
    const now = this.now();
    const result: SpaceLifecycleResult = { spaceUri: space.spaceUri, outcome: "error" };
    let inspection;
    try {
      inspection = await this.deps.admin.inspect(space.authorityDid, space.spaceUri);
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      await this.prisma.audienceSpace.update({ where: { id: space.id }, data: { lifecycleCheckedAt: now } });
      this.log("warn", "space lifecycle check failed; nothing changed", { spaceUri: space.spaceUri, error: result.error });
      return result;
    }

    let issue: Exclude<SpaceLifecycleOutcome, "ok" | "dropped" | "error" | "deleted-unconfirmed"> | "deleted" | null = null;
    if (inspection.state === "deleted") issue = "deleted";
    else if (inspection.state === "not-found") issue = "not-found";
    else if (inspection.policy.type !== "managedspace") issue = "policy-type";
    else {
      const p = inspection.policy as { managingApp: string; publishPolicy: boolean };
      if (p.managingApp !== this.deps.managingApp || p.publishPolicy) issue = "policy-drift";
    }

    if (issue === "deleted") {
      const since = space.lifecycleIssue === "deleted" && space.lifecycleIssueSince ? space.lifecycleIssueSince : now;
      if (now.getTime() - since.getTime() >= this.deps.confirmMs) {
        try {
          result.dropped = await this.drop(space, now);
        } catch (error) {
          // e.g. the migration fence during a cutover: retried next check.
          result.error = error instanceof Error ? error.message : String(error);
          this.log("error", "dropping a deleted space's copy failed; will retry", { spaceUri: space.spaceUri, error: result.error });
          return result;
        }
        result.outcome = "dropped";
        this.log("warn", "space deleted by its authority; dropped our copy", { spaceUri: space.spaceUri, ...result.dropped });
        return result;
      }
      await this.prisma.audienceSpace.update({
        where: { id: space.id },
        data: { lifecycleIssue: "deleted", lifecycleIssueSince: since, lifecycleCheckedAt: now },
      });
      result.outcome = "deleted-unconfirmed";
      this.log("warn", "space reported deleted; waiting to confirm", { spaceUri: space.spaceUri });
      return result;
    }

    await this.prisma.audienceSpace.update({
      where: { id: space.id },
      data: {
        lifecycleIssue: issue,
        lifecycleIssueSince: issue ? (space.lifecycleIssue === issue && space.lifecycleIssueSince ? space.lifecycleIssueSince : now) : null,
        lifecycleCheckedAt: now,
      },
    });
    result.outcome = issue ?? "ok";
    if (issue) this.log("warn", `space ${issue}`, { spaceUri: space.spaceUri });
    return result;
  }

  /** Our copy of a deleted space, dropped in one transaction. */
  private async drop(space: AudienceSpace, now: Date): Promise<{ posts: number; media: number; keys: number }> {
    const recordPrefix = `${space.spaceUri}/`;
    return this.prisma.$transaction(async (tx) => {
      const posts = await tx.post.updateMany({
        where: {
          creatorId: space.creatorId,
          deletedAt: null,
          OR: [{ accessPolicyUri: space.spaceUri }, { sourceUri: { startsWith: recordPrefix } }],
        },
        data: { deletedAt: now, spaceBodyCache: Prisma.DbNull },
      });
      const keys = await tx.contentKey.deleteMany({
        where: { OR: [{ accessPolicyUri: space.spaceUri }, { subjectUri: { startsWith: recordPrefix } }] },
      });
      const media = await tx.mediaAsset.updateMany({
        where: { creatorId: space.creatorId, sourceUri: { startsWith: recordPrefix } },
        data: { sourceUri: null, sourceCid: null, pdsBlobCid: null, encrypted: false },
      });
      await tx.spaceRepoSync.deleteMany({ where: { audienceSpaceId: space.id } });
      await tx.audienceSpace.update({
        where: { id: space.id },
        data: { status: "DELETED", lifecycleIssue: "deleted", lifecycleCheckedAt: now },
      });
      return { posts: posts.count, media: media.count, keys: keys.count };
    });
  }

  /**
   * Operator decision for a space the PDS no longer finds (see above): re-checks
   * it, and only if the PDS still answers not-found or deleted, drops our copy.
   * Without `execute`, reports what would be dropped and changes nothing.
   */
  async confirmDeleted(
    spaceUri: string,
    options: { execute: boolean },
  ): Promise<{ spaceUri: string; now: SpaceLifecycleOutcome; wouldDrop?: { posts: number; media: number; keys: number }; dropped?: { posts: number; media: number; keys: number } }> {
    const space = await this.prisma.audienceSpace.findUniqueOrThrow({ where: { spaceUri } });
    if (space.status !== "ACTIVE") throw new Error(`Space is ${space.status}; nothing to confirm`);
    const check = await this.checkSpace(space);
    if (check.outcome === "dropped") return { spaceUri, now: "dropped", dropped: check.dropped };
    if (check.outcome !== "not-found" && check.outcome !== "deleted-unconfirmed") return { spaceUri, now: check.outcome };
    const recordPrefix = `${spaceUri}/`;
    const wouldDrop = {
      posts: await this.prisma.post.count({
        where: {
          creatorId: space.creatorId,
          deletedAt: null,
          OR: [{ accessPolicyUri: spaceUri }, { sourceUri: { startsWith: recordPrefix } }],
        },
      }),
      media: await this.prisma.mediaAsset.count({ where: { creatorId: space.creatorId, sourceUri: { startsWith: recordPrefix } } }),
      keys: await this.prisma.contentKey.count({
        where: { OR: [{ accessPolicyUri: spaceUri }, { subjectUri: { startsWith: recordPrefix } }] },
      }),
    };
    if (!options.execute) return { spaceUri, now: check.outcome, wouldDrop };
    const dropped = await this.drop(await this.prisma.audienceSpace.findUniqueOrThrow({ where: { spaceUri } }), this.now());
    this.log("warn", "operator confirmed the space is gone; dropped our copy", { spaceUri, ...dropped });
    return { spaceUri, now: "dropped", dropped };
  }

  /**
   * Operator repair for "policy-drift" / "policy-type": puts back managedspace
   * naming our app. A different policy type loses its own state (e.g. a member
   * list); the dry run says so. Without `execute`, changes nothing.
   */
  async restorePolicy(spaceUri: string, options: { execute: boolean }): Promise<{ spaceUri: string; before: string | null; restored: boolean }> {
    const space = await this.prisma.audienceSpace.findUniqueOrThrow({ where: { spaceUri } });
    if (space.status !== "ACTIVE") throw new Error(`Space is ${space.status}; only ACTIVE spaces can be repaired`);
    const check = await this.checkSpace(space);
    if (check.outcome !== "policy-drift" && check.outcome !== "policy-type") {
      return { spaceUri, before: check.outcome, restored: false };
    }
    if (!options.execute) return { spaceUri, before: check.outcome, restored: false };
    await this.deps.admin.restorePolicy(space.authorityDid, spaceUri, this.deps.managingApp);
    const after = await this.checkSpace(await this.prisma.audienceSpace.findUniqueOrThrow({ where: { spaceUri } }));
    this.log("info", "restored space policy", { spaceUri, before: check.outcome, after: after.outcome });
    return { spaceUri, before: check.outcome, restored: after.outcome === "ok" };
  }

  /** Spaces of our type on each creator's PDS with no row at all. */
  async findOrphans(creatorDids: readonly string[]): Promise<OrphanSpace[]> {
    const orphans: OrphanSpace[] = [];
    for (const creatorDid of creatorDids) {
      const owned = await this.deps.admin.listOwned(creatorDid);
      if (owned.length === 0) continue;
      const known = new Set(
        (
          await this.prisma.audienceSpace.findMany({
            where: { spaceUri: { in: owned.map((s) => s.spaceUri) } },
            select: { spaceUri: true },
          })
        ).map((s) => s.spaceUri),
      );
      for (const s of owned) if (!known.has(s.spaceUri)) orphans.push({ creatorDid, ...s });
    }
    return orphans;
  }

  /** Deletes orphans nobody ever wrote to. Without `execute`, only lists them. */
  async deleteOrphans(creatorDids: readonly string[], options: { execute: boolean }): Promise<OrphanSpace[]> {
    const orphans = await this.findOrphans(creatorDids);
    for (const o of orphans) {
      if (o.hasRepo || !options.execute) continue;
      await this.deps.admin.deleteSpace(o.creatorDid, o.spaceUri);
      o.deleted = true;
      this.log("info", "deleted an empty orphaned space", { spaceUri: o.spaceUri });
    }
    return orphans;
  }
}
