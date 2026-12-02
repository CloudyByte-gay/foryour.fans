import { createHash } from "node:crypto";
import {
  Prisma,
  type AudienceSpace,
  type ContentKeyAudience,
  type Creator,
  type MediaAsset,
  type Post,
  type PrismaClient,
  type SpacesCreatorMigration,
  type SpacesMigrationItem,
} from "@foryour-fans/database";
import { NSID } from "@foryour-fans/lexicons";
import {
  nextTid,
  spaceRecordUri,
  type AudienceSpaceStore,
  type PulledSpaceRecord,
  type SpaceBlobReader,
  type SpaceRepoPuller,
} from "@foryour-fans/atproto";
import { MAX_SPACE_MEDIA_PLAINTEXT_BYTES } from "./atprotoSpacesRepository.js";
import { ensureAudienceSpace } from "./audienceSpaces.js";
import { spaceBodyCacheOf, toSpaceBodyCacheJson } from "./spaceBodies.js";
import type { ContentCrypto } from "./types.js";

/**
 * Spaces step 04b (docs/spaces-migration-rehearsal.md): copies a creator's
 * existing gated content into their audience spaces, resumably, without
 * changing what the app serves. Cutover and rollback are step 04c.
 *
 * Stages, per creator, on every run:
 *
 * 1. **Inventory.** Classifies every post: legacy gated (Postgres-
 *    authoritative, the content to migrate), already in a space (step 03),
 *    gated in the public repo (the creator-owned PoC: counted, not copied,
 *    and its ciphertext stays public), public (untouched), deleted.
 * 2. **Plan.** One item per legacy gated post and per attached media asset,
 *    with a hash of the source's canonical fields. New/changed sources
 *    become PENDING; vanished ones (deleted, made public) REMOVE_PENDING.
 *    Media that can't go into a space is BLOCKED with a reason, and so is
 *    any post using it.
 * 3. **Provision.** The audience space each item belongs in.
 * 4. **Copy.** Media first, then posts. Each item's rkey and content key
 *    are persisted before its first PDS write, so a retry overwrites the
 *    same record. A post is re-read after its write: deleted meanwhile →
 *    its copy is removed (deletion wins); changed meanwhile → stays PENDING.
 * 5. **Remove** copies whose source is gone.
 * 6. **Verify.** A verified snapshot of each space, then for every item:
 *    the record is there with the CID we wrote, decrypts to a body (or,
 *    via the blob, bytes) whose hash matches the source, and its audience
 *    and attachments match. Records nobody accounts for are reported and
 *    block VERIFIED.
 *
 * Nothing here points a Post or MediaAsset row at a copy, creates a
 * ContentKey, or deletes source data: until cutover the legacy rows stay
 * authoritative and fans see no change. The sync worker leaves staged
 * copies alone (spaceSync.ts). Changes made meanwhile are journaled by a
 * database trigger; a run reconciles against the current source and
 * advances the creator's journal cursor to the high-water mark it read
 * before planning.
 */

export interface MigrationCrypto extends ContentCrypto {
  encryptBytes: NonNullable<ContentCrypto["encryptBytes"]>;
  unwrapKey(wrapped: string): Buffer;
  decryptText(payload: { algorithm: string; iv: string; ciphertext: string }, key: Buffer): string;
  decryptBytes(payload: { algorithm: string; iv: string; ciphertext: string }, key: Buffer): Uint8Array;
}

export interface SpacesMigratorDeps {
  spaceStore: AudienceSpaceStore;
  /** Verification reads spaces back through a verified snapshot pull. */
  puller: SpaceRepoPuller;
  blobReader: SpaceBlobReader;
  crypto: MigrationCrypto;
  /** `did#serviceId` written into new spaces' policy (ATPROTO_SPACES_MANAGING_APP). */
  managingApp: string;
  sourceApp: string;
  readMediaBytes(storageKey: string): Promise<Uint8Array>;
  /** The cohort on a probed host. Others are reported and left alone. */
  isEligible(creator: { did: string; pdsUrl: string | null }): boolean;
  /** Throws if the creator's OAuth session can't be restored. */
  checkSession(did: string): Promise<void>;
  /** An item that fails this many times is FAILED until `retryFailed`. Default 5. */
  maxAttempts?: number;
  /** Minimum gap between PDS writes to one host. Default 200 ms. */
  writeIntervalMs?: number;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, context: Record<string, unknown>) => void;
}

export type PostClass = "legacy" | "in-space" | "poc-public-repo" | "public" | "deleted";

/** Per-creator counts. Never bodies, hashes or fan identities. */
export interface CreatorMigrationReport {
  did: string;
  /** Not eligible / no session / wrong state: nothing was done. */
  skipped?: string;
  state?: SpacesCreatorMigration["state"] | "LEGACY";
  posts: Record<PostClass, number>;
  legacyMedia: { count: number; bytes: number };
  /** Plan: what this run would do (dry run) or did (execute). */
  plan: { create: number; rewrite: number; unchanged: number; remove: number; blocked: Record<string, number> };
  spacesToProvision: number;
  written?: number;
  removed?: number;
  failed?: number;
  verified?: number;
  verifyMismatches?: number;
  unexpectedRecords?: number;
  journalEntries?: number;
  error?: string;
}

type ItemKind = "post" | "media";

export interface CutoverReport {
  did: string;
  /** ready: dry run passed; cut-over: switched; aborted: fence lifted, nothing switched; refused: not attempted. */
  outcome: "ready" | "cut-over" | "aborted" | "refused";
  reason?: string;
  posts?: number;
  media?: number;
  items?: Record<string, number>;
  /** The drain pass, when it didn't verify. */
  pass?: CreatorMigrationReport;
}

/** Step 06f retirement: drop the rollback snapshots once the rollback window has passed. */
export interface RetireReport {
  did: string;
  outcome: "ready" | "retired" | "refused";
  reason?: string;
  /** Rollback snapshots (legacy plaintext bodies) that would be / were deleted. */
  snapshots?: number;
  journalEntries?: number;
  /** Snapshotted posts not fully served from their space (IDs only). */
  problems?: Array<{ postId: string; problem: string }>;
}

export interface RollbackReport {
  did: string;
  outcome: "ready" | "rolled-back" | "aborted" | "refused";
  reason?: string;
  /** Pre-cutover: copies staged in the spaces, and how many were removed. */
  stagedCopies?: number;
  stagedRemoved?: number;
  /** Post-cutover. */
  postsRestored?: number;
  postsFromSnapshot?: number;
  mediaRestored?: number;
  /** Journal entries since cutover: changes made while the spaces were primary. */
  changesSinceCutover?: number;
  /** What blocks the rollback, by kind and reason (IDs only). */
  problems?: Array<{ kind: "post" | "media"; id: string; problem: string }>;
  orphansRemoved?: number;
  orphansLeft?: number;
}

interface RestoreFields {
  text: string;
  sourceUri: string | null;
  sourceCid: string | null;
  canonicalUri: string | null;
  accessPolicyUri: string | null;
  isAuthoritative: boolean;
  indexedAt: string | null;
}

interface RestorePlan {
  posts: Array<{ postId: string; text: string; snapshot?: RestoreFields }>;
  media: Array<{ mediaAssetId: string; keyId: string }>;
  problems: Array<{ kind: "post" | "media"; id: string; problem: string }>;
  /** Space records of content created after cutover (no migration item). */
  orphans: Array<{ spaceUri: string; collection: string; rkey: string }>;
  fromSnapshot: number;
  journalSinceCutover: number;
}

function summarizeRestore(plan: RestorePlan, _migration: SpacesCreatorMigration): Partial<RollbackReport> {
  return {
    postsRestored: plan.posts.length,
    postsFromSnapshot: plan.fromSnapshot,
    mediaRestored: plan.media.length,
    changesSinceCutover: plan.journalSinceCutover,
    ...(plan.problems.length ? { problems: plan.problems } : {}),
  };
}

function rkeyOf(uri: string): string {
  return uri.slice(uri.lastIndexOf("/") + 1);
}

/** What a source wants its item to be. */
interface DesiredItem {
  kind: ItemKind;
  sourceId: string;
  audience: ContentKeyAudience;
  minimumTierId: string | null;
  sourceHash: string;
  blockedReason: string | null;
}

interface Inventory {
  creator: Creator;
  posts: PostWithMedia[];
  classes: Map<string, PostClass>;
  desired: DesiredItem[];
  legacyMedia: { count: number; bytes: number };
}

type PostWithMedia = Post & { media: Array<{ sortOrder: number; mediaAsset: MediaAsset }> };

class RateLimitedError extends Error {}

export class SpacesMigrator {
  private readonly maxAttempts: number;
  private readonly writeIntervalMs: number;
  private readonly now: () => Date;
  private readonly log: NonNullable<SpacesMigratorDeps["log"]>;
  private readonly lastWriteByHost = new Map<string, number>();

  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: SpacesMigratorDeps,
  ) {
    this.maxAttempts = deps.maxAttempts ?? 5;
    this.writeIntervalMs = deps.writeIntervalMs ?? 200;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  /** The no-write dry run: what `run` would do for each creator. */
  async plan(creatorDids: readonly string[]): Promise<CreatorMigrationReport[]> {
    const reports: CreatorMigrationReport[] = [];
    for (const did of creatorDids) {
      const creator = await this.prisma.creator.findUnique({ where: { did } });
      if (!creator) {
        reports.push({ ...emptyReport(did), skipped: "unknown-creator" });
        continue;
      }
      const inventory = await this.inventory(creator);
      const migration = await this.prisma.spacesCreatorMigration.findUnique({
        where: { creatorId: creator.id },
        include: { items: true },
      });
      const report = this.report(inventory, migration?.items ?? []);
      report.state = migration?.state ?? "LEGACY";
      if (!this.deps.isEligible(creator)) report.skipped = "not-eligible";
      reports.push(report);
    }
    return reports;
  }

  /**
   * Executes every stage for each creator. Safe to rerun at any point,
   * including after a crash: items carry their own progress.
   */
  async run(options: {
    creatorDids: readonly string[];
    jobId: string;
    retryFailed?: boolean;
  }): Promise<CreatorMigrationReport[]> {
    const reports: CreatorMigrationReport[] = [];
    for (const did of options.creatorDids) {
      reports.push(await this.runCreator(did, options));
    }
    return reports;
  }

  private async runCreator(
    did: string,
    options: { jobId: string; retryFailed?: boolean },
  ): Promise<CreatorMigrationReport> {
    const creator = await this.prisma.creator.findUnique({ where: { did } });
    if (!creator) return { ...emptyReport(did), skipped: "unknown-creator" };
    if (!this.deps.isEligible(creator)) return { ...emptyReport(did), skipped: "not-eligible" };

    const existing = await this.prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
    if (existing && !["COPYING", "VERIFIED", "BLOCKED"].includes(existing.state)) {
      // Fenced, cut over, rolling back or retired: cutover/rollback's job.
      return { ...emptyReport(did), state: existing.state, skipped: `state-${existing.state.toLowerCase()}` };
    }
    try {
      await this.deps.checkSession(did);
    } catch (error) {
      // No session (expired, revoked, never granted): change nothing.
      if (existing) {
        await this.prisma.spacesCreatorMigration.update({
          where: { id: existing.id },
          data: { lastError: `oauth-unavailable: ${message(error)}`, lastJobId: options.jobId },
        });
      }
      return { ...emptyReport(did), state: existing?.state ?? "LEGACY", skipped: "oauth-unavailable" };
    }

    // From here the trigger journals this creator's writes.
    const migration =
      existing ??
      (await this.prisma.spacesCreatorMigration.upsert({
        where: { creatorId: creator.id },
        create: { creatorId: creator.id },
        update: {},
      }));
    try {
      const { report, outcome, highWater } = await this.pass(creator, migration, options);
      await this.prisma.spacesCreatorMigration.update({
        where: { id: migration.id },
        data: {
          state: outcome,
          blockedReason: outcome === "BLOCKED" ? "items-blocked" : null,
          journalCursor: highWater,
          lastJobId: options.jobId,
          lastError: null,
          ...(outcome === "VERIFIED" ? { verifiedAt: this.now() } : {}),
        },
      });
      report.state = outcome;
      return report;
    } catch (error) {
      const report = { ...emptyReport(did), state: migration.state, error: message(error) };
      await this.prisma.spacesCreatorMigration.update({
        where: { id: migration.id },
        data: { lastError: report.error, lastJobId: options.jobId },
      });
      this.log("error", "space migration pass stopped", { did, error: report.error });
      return report;
    }
  }

  /**
   * Every copy stage once, without changing the migration's state: the
   * outcome says what it should become. Throws if the pass stopped.
   */
  private async pass(
    creator: Creator,
    migration: SpacesCreatorMigration,
    options: { retryFailed?: boolean },
  ): Promise<{ report: CreatorMigrationReport; outcome: "VERIFIED" | "BLOCKED" | "COPYING"; highWater: bigint }> {
    // High-water mark first: anything journaled after it is seen next run.
    const highWater =
      (await this.prisma.spacesMigrationJournal.aggregate({ where: { creatorId: creator.id }, _max: { id: true } }))._max
        .id ?? migration.journalCursor;
    const journalEntries = await this.prisma.spacesMigrationJournal.count({
      where: { creatorId: creator.id, id: { gt: migration.journalCursor, lte: highWater } },
    });

    const inventory = await this.inventory(creator);
    const items = await this.prisma.spacesMigrationItem.findMany({ where: { migrationId: migration.id } });
    const report = this.report(inventory, items);
    report.journalEntries = journalEntries;

    if (options.retryFailed) {
      await this.prisma.spacesMigrationItem.updateMany({
        where: { migrationId: migration.id, state: "FAILED" },
        data: { state: "PENDING", attempts: 0 },
      });
    }
    await this.applyPlan(creator, migration.id, inventory);
    await this.provision(creator, migration.id, inventory);
    report.written = await this.copy(creator, migration.id);
    report.removed = await this.removeStale(creator, migration.id);
    Object.assign(report, await this.verify(creator, migration.id));

    const counts = await this.itemCounts(migration.id);
    report.failed = counts.FAILED ?? 0;
    const verified =
      report.verifyMismatches === 0 &&
      report.unexpectedRecords === 0 &&
      !counts.PENDING &&
      !counts.REMOVE_PENDING &&
      !counts.FAILED &&
      !counts.BLOCKED &&
      !counts.WRITTEN;
    const outcome = verified ? "VERIFIED" : (counts.BLOCKED ?? 0) > 0 ? "BLOCKED" : "COPYING";
    return { report, outcome, highWater };
  }

  // ---------------------------------------------------------------- 04c

  /**
   * Step 04c: switches a VERIFIED creator's migrated content to the spaces.
   *
   * 1. Fence: state → CUTTING_OVER. The journal trigger now refuses writes
   *    to the creator's posts and media; a barrier on the per-creator
   *    advisory lock waits out writes already past the check.
   * 2. Drain: one more full pass. Anything short of VERIFIED aborts.
   * 3. Switch, in one transaction (bypassing the fence): per post, keep the
   *    legacy fields as a rollback snapshot, create its ContentKey from the
   *    item, point the row at its copy (text cleared, isAuthoritative
   *    false); per media asset, its ContentKey and space pointers. Each
   *    post's source hash is re-checked first. State → SPACES_PRIMARY with
   *    the journal checkpoint.
   *
   * Any failure lifts the fence and leaves the legacy rows authoritative.
   * `dryRun` only reports whether the creator is ready.
   */
  async cutover(did: string, options: { jobId: string; dryRun?: boolean }): Promise<CutoverReport> {
    const creator = await this.prisma.creator.findUnique({ where: { did } });
    if (!creator) return { did, outcome: "refused", reason: "unknown-creator" };
    if (!this.deps.isEligible(creator)) return { did, outcome: "refused", reason: "not-eligible" };
    const migration = await this.prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
    if (migration?.state !== "VERIFIED") {
      return { did, outcome: "refused", reason: `state-${(migration?.state ?? "LEGACY").toLowerCase()}` };
    }
    if (options.dryRun) {
      const counts = await this.itemCounts(migration.id);
      return { did, outcome: "ready", posts: 0, media: 0, items: counts };
    }
    try {
      await this.deps.checkSession(did);
    } catch (error) {
      return { did, outcome: "refused", reason: `oauth-unavailable: ${message(error)}` };
    }

    if (!(await this.fence(migration.id, "VERIFIED", "CUTTING_OVER"))) {
      return { did, outcome: "refused", reason: "state-changed" };
    }
    try {
      await this.drainWriters(creator.id);
      const { report, outcome, highWater } = await this.pass(creator, migration, {});
      if (outcome !== "VERIFIED") {
        await this.unfence(migration.id, outcome, { journalCursor: highWater, lastError: "cutover aborted: not verified under the fence" });
        return { did, outcome: "aborted", reason: `not-verified (${outcome.toLowerCase()})`, pass: report };
      }
      const switched = await this.switchToSpaces(creator, migration.id, options.jobId);
      this.log("info", "space migration cut over", { did, posts: switched.posts, media: switched.media });
      return { did, outcome: "cut-over", ...switched };
    } catch (error) {
      await this.unfence(migration.id, "VERIFIED", { lastError: `cutover aborted: ${message(error)}` });
      this.log("error", "space migration cutover aborted", { did, error: message(error) });
      return { did, outcome: "aborted", reason: message(error) };
    }
  }

  private async switchToSpaces(
    creator: Creator,
    migrationId: string,
    jobId: string,
  ): Promise<{ posts: number; media: number }> {
    const items = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, state: "VERIFIED" },
      include: { audienceSpace: true },
    });
    const now = this.now();
    let posts = 0;
    let media = 0;
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('foryour.spaces_migration_bypass', 'on', true)`;
        for (const item of items.filter((i) => i.kind === "media")) {
          const space = item.audienceSpace!;
          await tx.contentKey.create({
            data: {
              creatorId: creator.id,
              subjectUri: item.targetUri!,
              subjectType: "media",
              algorithm: item.algorithm!,
              wrappedKey: item.wrappedKey!,
              audience: space.audience,
              requiredTierId: space.audience === "TIER" ? space.minimumTierId : null,
              accessPolicyUri: space.spaceUri,
            },
          });
          await tx.mediaAsset.update({
            where: { id: item.sourceId },
            data: { sourceUri: item.targetUri, sourceCid: item.targetCid, pdsBlobCid: item.blobCid, encrypted: true },
          });
          media++;
        }
        for (const item of items.filter((i) => i.kind === "post")) {
          const space = item.audienceSpace!;
          const post = (await tx.post.findUnique({
            where: { id: item.sourceId },
            include: { media: { include: { mediaAsset: true }, orderBy: { sortOrder: "asc" } } },
          })) as PostWithMedia | null;
          const mediaItems = post ? await this.mediaItemsFor(migrationId, post) : null;
          if (
            !post ||
            classify(post, new Set()) !== "legacy" ||
            !mediaItems ||
            postSourceHash(post, space.audience, space.minimumTierId, mediaItems.map((m) => m.sourceHash!)) !== item.writtenHash
          ) {
            throw new Error(`post ${item.sourceId} changed under the fence`);
          }
          await tx.spacesMigrationSnapshot.create({
            data: {
              migrationId,
              postId: post.id,
              fields: {
                text: post.text,
                sourceUri: post.sourceUri,
                sourceCid: post.sourceCid,
                canonicalUri: post.canonicalUri,
                accessPolicyUri: post.accessPolicyUri,
                isAuthoritative: post.isAuthoritative,
                indexedAt: post.indexedAt?.toISOString() ?? null,
              },
            },
          });
          await tx.contentKey.create({
            data: {
              creatorId: creator.id,
              postId: post.id,
              subjectUri: item.targetUri!,
              subjectType: "post",
              algorithm: item.algorithm!,
              wrappedKey: item.wrappedKey!,
              audience: space.audience,
              requiredTierId: space.audience === "TIER" ? space.minimumTierId : null,
              accessPolicyUri: space.spaceUri,
            },
          });
          await tx.post.update({
            where: { id: post.id },
            data: {
              text: "",
              sourceUri: item.targetUri,
              sourceCid: item.targetCid,
              canonicalUri: item.targetUri,
              accessPolicyUri: space.spaceUri,
              isAuthoritative: false,
              indexedAt: now,
              spaceBodyCache: toSpaceBodyCacheJson(
                spaceBodyCacheOf(item.encryptedBody as { algorithm?: unknown; iv?: unknown; ciphertext?: unknown }, item.targetCid!),
              ),
            },
          });
          posts++;
        }
        const checkpoint =
          (await tx.spacesMigrationJournal.aggregate({ where: { creatorId: creator.id }, _max: { id: true } }))._max.id ??
          null;
        await tx.spacesCreatorMigration.update({
          where: { id: migrationId },
          data: {
            state: "SPACES_PRIMARY",
            cutoverAt: now,
            cutoverJournalId: checkpoint,
            journalCursor: checkpoint ?? undefined,
            lastJobId: jobId,
            lastError: null,
          },
        });
      },
      { timeout: 120_000 },
    );
    return { posts, media };
  }

  /**
   * Step 04c rollback. Before cutover (COPYING / VERIFIED / BLOCKED): the
   * legacy rows were never changed, so this removes the staged copies from
   * the spaces and drops the migration (the creator is LEGACY again).
   *
   * After cutover (SPACES_PRIMARY): fences the creator, then brings every
   * live gated post and media asset held in their spaces back to the
   * private legacy path, including posts created or edited since cutover.
   * Bodies come from the spaces (decrypted with their keys); a post
   * unchanged since cutover may fall back to its snapshot if its record
   * can't be read. Media must still be in object storage with matching
   * bytes. Deleted posts stay deleted. Refused, with the fence lifted and
   * nothing changed, if anything would be lost or land in a different
   * audience. On success, in one transaction: rows restored, keys and
   * snapshots dropped, state → COPYING. Then the space records of content
   * that was never a migration item (created after cutover) are deleted.
   * `dryRun` runs every check without fencing or writing.
   */
  /**
   * Step 06f: retirement (runbook step 8), the separately authorized cleanup.
   * For a creator whose cutover is older than `retentionMs`, deletes the
   * rollback snapshots (the legacy plaintext bodies cutover kept) and the
   * change journal, and marks the migration RETIRED. Refuses unless every
   * snapshotted post is still served from its space (no-longer-legacy row,
   * key, body cache) and, by default, the creator's key vault holds every
   * key: after this the space plus the keys are the only copy of a body.
   * App object storage is untouched: it still serves media. Rollback is no
   * longer offered afterwards. Without `dryRun: false`, changes nothing.
   */
  async retire(
    did: string,
    options: { retentionMs: number; dryRun?: boolean; requireKeyVault?: boolean },
  ): Promise<RetireReport> {
    const dryRun = options.dryRun ?? true;
    const creator = await this.prisma.creator.findUnique({ where: { did } });
    if (!creator) return { did, outcome: "refused", reason: "unknown-creator" };
    const migration = await this.prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
    if (migration?.state !== "SPACES_PRIMARY") {
      return { did, outcome: "refused", reason: `state-${(migration?.state ?? "LEGACY").toLowerCase()}` };
    }
    if (!migration.cutoverAt || this.now().getTime() - migration.cutoverAt.getTime() < options.retentionMs) {
      return { did, outcome: "refused", reason: "inside-retention-window" };
    }
    if (options.requireKeyVault ?? true) {
      if (!creator.keyVaultPublicKey) return { did, outcome: "refused", reason: "no-key-vault" };
      const pending = await this.prisma.contentKey.count({
        where: { creatorId: creator.id, NOT: { vaultRecipient: creator.keyVaultPublicKey } },
      });
      const unset = await this.prisma.contentKey.count({ where: { creatorId: creator.id, vaultRecipient: null } });
      if (pending + unset > 0) return { did, outcome: "refused", reason: "key-vault-behind" };
    }
    const snapshots = await this.prisma.spacesMigrationSnapshot.findMany({ where: { migrationId: migration.id } });
    const problems: NonNullable<RetireReport["problems"]> = [];
    for (const s of snapshots) {
      const post = await this.prisma.post.findUnique({ where: { id: s.postId }, include: { contentKey: true } });
      if (!post || post.deletedAt) continue; // nothing left to serve
      if (post.isAuthoritative || !post.accessPolicyUri?.startsWith("at:space/")) problems.push({ postId: post.id, problem: "not-in-space" });
      else if (!post.contentKey) problems.push({ postId: post.id, problem: "no-key" });
      else if (!post.spaceBodyCache) problems.push({ postId: post.id, problem: "no-body-cache" });
    }
    const journalEntries = await this.prisma.spacesMigrationJournal.count({ where: { creatorId: creator.id } });
    if (problems.length > 0) return { did, outcome: "refused", reason: "posts-not-served-from-space", snapshots: snapshots.length, problems };
    if (dryRun) return { did, outcome: "ready", snapshots: snapshots.length, journalEntries };
    await this.prisma.$transaction([
      this.prisma.spacesMigrationSnapshot.deleteMany({ where: { migrationId: migration.id } }),
      this.prisma.spacesMigrationJournal.deleteMany({ where: { creatorId: creator.id } }),
      this.prisma.spacesCreatorMigration.update({ where: { id: migration.id }, data: { state: "RETIRED", lastError: null } }),
    ]);
    this.log("info", "spaces migration retired", { did, snapshots: snapshots.length, journalEntries });
    return { did, outcome: "retired", snapshots: snapshots.length, journalEntries };
  }

  async rollback(did: string, options: { jobId: string; dryRun?: boolean }): Promise<RollbackReport> {
    const creator = await this.prisma.creator.findUnique({ where: { did } });
    if (!creator) return { did, outcome: "refused", reason: "unknown-creator" };
    const migration = await this.prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
    if (!migration) return { did, outcome: "refused", reason: "state-legacy" };
    if (["COPYING", "VERIFIED", "BLOCKED"].includes(migration.state)) {
      return this.abandon(creator, migration, options);
    }
    if (migration.state !== "SPACES_PRIMARY") {
      return { did, outcome: "refused", reason: `state-${migration.state.toLowerCase()}` };
    }
    try {
      await this.deps.checkSession(did);
    } catch (error) {
      return { did, outcome: "refused", reason: `oauth-unavailable: ${message(error)}` };
    }

    if (options.dryRun) {
      const plan = await this.planRestore(creator, migration);
      return { did, outcome: plan.problems.length ? "refused" : "ready", ...summarizeRestore(plan, migration) };
    }
    if (!(await this.fence(migration.id, "SPACES_PRIMARY", "ROLLING_BACK"))) {
      return { did, outcome: "refused", reason: "state-changed" };
    }
    let plan: RestorePlan;
    try {
      await this.drainWriters(creator.id);
      plan = await this.planRestore(creator, migration);
      if (plan.problems.length > 0) {
        await this.unfence(migration.id, "SPACES_PRIMARY", { lastError: `rollback refused: ${plan.problems.length} problem(s)` });
        return { did, outcome: "refused", reason: "would-lose-or-misroute-content", ...summarizeRestore(plan, migration) };
      }
      await this.applyRestore(creator, migration, plan, options.jobId);
    } catch (error) {
      await this.unfence(migration.id, "SPACES_PRIMARY", { lastError: `rollback aborted: ${message(error)}` });
      return { did, outcome: "aborted", reason: message(error) };
    }

    // The rows no longer point at these; removing them is cleanup, retried
    // by the copy job's verification (as unexpected records) if it fails.
    let orphansRemoved = 0;
    const orphanErrors: string[] = [];
    for (const o of plan.orphans) {
      try {
        await this.throttle(creator);
        await this.deps.spaceStore.deleteSpaceRecord(creator.did, o.spaceUri, { collection: o.collection, rkey: o.rkey });
        orphansRemoved++;
      } catch (error) {
        orphanErrors.push(message(error));
      }
    }
    this.log("info", "space migration rolled back", { did, posts: plan.posts.length, media: plan.media.length });
    return {
      did,
      outcome: "rolled-back",
      ...summarizeRestore(plan, migration),
      orphansRemoved,
      orphansLeft: plan.orphans.length - orphansRemoved,
    };
  }

  /** Pre-cutover rollback: remove staged copies, then forget the migration. */
  private async abandon(
    creator: Creator,
    migration: SpacesCreatorMigration,
    options: { dryRun?: boolean },
  ): Promise<RollbackReport> {
    const staged = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId: migration.id, targetCid: { not: null } },
      include: { audienceSpace: true },
    });
    if (options.dryRun) return { did: creator.did, outcome: "ready", stagedCopies: staged.length };
    staged.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "post" ? -1 : 1));
    for (const item of staged) {
      try {
        await this.removeOne(creator, item);
      } catch (error) {
        await this.prisma.spacesCreatorMigration.update({
          where: { id: migration.id },
          data: { lastError: `rollback: removing staged copies failed: ${message(error)}` },
        });
        return { did: creator.did, outcome: "aborted", reason: message(error), stagedCopies: staged.length };
      }
    }
    await this.prisma.spacesCreatorMigration.delete({ where: { id: migration.id } });
    return { did: creator.did, outcome: "rolled-back", stagedCopies: staged.length, stagedRemoved: staged.length };
  }

  private async planRestore(creator: Creator, migration: SpacesCreatorMigration): Promise<RestorePlan> {
    const spaces = await this.prisma.audienceSpace.findMany({ where: { creatorId: creator.id } });
    const bySpaceUri = new Map(spaces.map((s) => [s.spaceUri, s]));
    const plan: RestorePlan = { posts: [], media: [], problems: [], orphans: [], fromSnapshot: 0, journalSinceCutover: 0 };
    plan.journalSinceCutover = await this.prisma.spacesMigrationJournal.count({
      where: { creatorId: creator.id, id: { gt: migration.cutoverJournalId ?? 0n } },
    });
    const items = await this.prisma.spacesMigrationItem.findMany({ where: { migrationId: migration.id } });
    const itemByTarget = new Map(items.filter((i) => i.targetUri).map((i) => [i.targetUri!, i]));
    const snapshots = new Map(
      (await this.prisma.spacesMigrationSnapshot.findMany({ where: { migrationId: migration.id } })).map((s) => [s.postId, s]),
    );

    // One verified snapshot per space.
    const records = new Map<string, PulledSpaceRecord>();
    const unreadable = new Set<string>();
    for (const space of spaces) {
      try {
        const pulled = await this.deps.puller.pull({
          spaceUri: space.spaceUri,
          authorityDid: creator.did,
          repoDid: creator.did,
          lookup: async () => null,
        });
        if (pulled.type === "snapshot") {
          for (const r of pulled.records) records.set(spaceRecordUri(space.spaceUri, creator.did, r.collection, r.rkey), r);
        }
      } catch (error) {
        unreadable.add(space.spaceUri);
        this.log("warn", "rollback could not read a space", { spaceUri: space.spaceUri, error: message(error) });
      }
    }

    const posts = await this.prisma.post.findMany({
      where: { creatorId: creator.id, deletedAt: null, visibility: { not: "PUBLIC" }, accessPolicyUri: { in: [...bySpaceUri.keys()] } },
      include: { contentKey: true },
    });
    for (const post of posts) {
      const space = bySpaceUri.get(post.accessPolicyUri!)!;
      const audience: ContentKeyAudience = post.visibility === "TIER" ? "TIER" : "SUBSCRIBERS";
      if (space.audience !== audience || space.minimumTierId !== (audience === "TIER" ? post.minimumTierId : null)) {
        plan.problems.push({ kind: "post", id: post.id, problem: "audience" });
        continue;
      }
      const snapshot = snapshots.get(post.id);
      const item = post.sourceUri ? itemByTarget.get(post.sourceUri) : undefined;
      const unchangedSinceCutover = !!snapshot && !!item && item.targetCid === post.sourceCid;
      const record = post.sourceUri ? records.get(post.sourceUri) : undefined;
      let text: string | null = null;
      if (record && post.contentKey) {
        const body = record.value.encryptedBody as { algorithm?: string; keyRef?: string; iv?: string; ciphertext?: string } | undefined;
        if (body?.keyRef === post.sourceUri) {
          text = attemptDecrypt(() =>
            this.deps.crypto.decryptText(
              { algorithm: body.algorithm ?? "", iv: body.iv ?? "", ciphertext: body.ciphertext ?? "" },
              this.deps.crypto.unwrapKey(post.contentKey!.wrappedKey),
            ),
          );
        }
      }
      if (text === null && unchangedSinceCutover) {
        text = (snapshot.fields as { text: string }).text;
        plan.fromSnapshot++;
      }
      if (text === null) {
        const problem = !post.contentKey ? "no-key" : unreadable.has(space.spaceUri) ? "space-unreadable" : record ? "undecryptable" : "record-missing";
        plan.problems.push({ kind: "post", id: post.id, problem });
        continue;
      }
      plan.posts.push({ postId: post.id, text, snapshot: snapshot?.fields as RestoreFields | undefined });
      if (post.sourceUri && !item) {
        plan.orphans.push({ spaceUri: space.spaceUri, collection: NSID.post, rkey: rkeyOf(post.sourceUri) });
      }
    }

    const mediaKeys = await this.prisma.contentKey.findMany({
      where: { creatorId: creator.id, subjectType: "media", accessPolicyUri: { in: [...bySpaceUri.keys()] } },
    });
    for (const key of mediaKeys) {
      const asset = await this.prisma.mediaAsset.findUnique({ where: { sourceUri: key.subjectUri } });
      if (!asset) continue;
      const space = bySpaceUri.get(key.accessPolicyUri!)!;
      // The plaintext must still be in object storage: rollback serves from it.
      let stored: Uint8Array | null = null;
      try {
        stored = await this.deps.readMediaBytes(asset.storageKey);
      } catch {
        stored = null;
      }
      if (!stored || stored.length !== asset.size) {
        plan.problems.push({ kind: "media", id: asset.id, problem: "object-missing" });
        continue;
      }
      const item = itemByTarget.get(key.subjectUri);
      const record = records.get(key.subjectUri);
      let matches = false;
      if (record && asset.pdsBlobCid) {
        try {
          const encryption = record.value.encryption as { algorithm?: string; iv?: string } | undefined;
          const blob = await this.deps.blobReader.getBlob({
            spaceUri: space.spaceUri,
            authorityDid: creator.did,
            repoDid: creator.did,
            cid: asset.pdsBlobCid,
          });
          const plain = attemptDecrypt(() =>
            this.deps.crypto.decryptBytes(
              { algorithm: encryption?.algorithm ?? "", iv: encryption?.iv ?? "", ciphertext: Buffer.from(blob).toString("base64") },
              this.deps.crypto.unwrapKey(key.wrappedKey),
            ),
          );
          matches = plain !== null && sha256(plain) === sha256(stored);
        } catch {
          matches = false;
        }
      }
      if (!matches && item?.contentHash && sha256(stored) === item.contentHash) {
        matches = true; // unchanged since copy, verified then
      }
      if (!matches) {
        plan.problems.push({ kind: "media", id: asset.id, problem: "bytes-differ" });
        continue;
      }
      plan.media.push({ mediaAssetId: asset.id, keyId: key.id });
      if (!item) plan.orphans.push({ spaceUri: space.spaceUri, collection: NSID.media, rkey: rkeyOf(key.subjectUri) });
    }
    return plan;
  }

  private async applyRestore(creator: Creator, migration: SpacesCreatorMigration, plan: RestorePlan, jobId: string): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT set_config('foryour.spaces_migration_bypass', 'on', true)`;
        for (const p of plan.posts) {
          await tx.contentKey.deleteMany({ where: { postId: p.postId } });
          await tx.post.update({
            where: { id: p.postId },
            data: {
              text: p.text,
              sourceUri: p.snapshot?.sourceUri ?? null,
              sourceCid: p.snapshot?.sourceCid ?? null,
              canonicalUri: p.snapshot?.canonicalUri ?? null,
              accessPolicyUri: p.snapshot?.accessPolicyUri ?? null,
              isAuthoritative: true,
              indexedAt: p.snapshot?.indexedAt ? new Date(p.snapshot.indexedAt) : null,
              spaceBodyCache: Prisma.DbNull,
            },
          });
        }
        for (const m of plan.media) {
          await tx.contentKey.delete({ where: { id: m.keyId } });
          await tx.mediaAsset.update({
            where: { id: m.mediaAssetId },
            data: { sourceUri: null, sourceCid: null, pdsBlobCid: null, encrypted: false },
          });
        }
        await tx.spacesMigrationSnapshot.deleteMany({ where: { migrationId: migration.id } });
        const head = (await tx.spacesMigrationJournal.aggregate({ where: { creatorId: creator.id }, _max: { id: true } }))._max.id;
        await tx.spacesCreatorMigration.update({
          where: { id: migration.id },
          data: {
            state: "COPYING",
            cutoverAt: null,
            cutoverJournalId: null,
            verifiedAt: null,
            journalCursor: head ?? undefined,
            lastJobId: jobId,
            lastError: null,
          },
        });
      },
      { timeout: 120_000 },
    );
  }

  /** Atomically moves the migration from `from` to a fencing state. */
  private async fence(migrationId: string, from: SpacesCreatorMigration["state"], to: "CUTTING_OVER" | "ROLLING_BACK"): Promise<boolean> {
    const moved = await this.prisma.spacesCreatorMigration.updateMany({ where: { id: migrationId, state: from }, data: { state: to } });
    return moved.count === 1;
  }

  private async unfence(
    migrationId: string,
    to: SpacesCreatorMigration["state"],
    data: { journalCursor?: bigint; lastError: string },
  ): Promise<void> {
    await this.prisma.spacesCreatorMigration.update({ where: { id: migrationId }, data: { state: to, ...data } });
  }

  /**
   * Waits until every write that passed the trigger's fence check before
   * the fence went up has finished: they hold the creator's advisory lock
   * shared until commit, and this takes it exclusively once.
   */
  private async drainWriters(creatorId: string): Promise<void> {
    const key = `spaces-migration:${creatorId}`;
    await this.prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0))`;
    });
  }

  /** Stage 1 and the desired half of stage 2. Read-only. */
  private async inventory(creator: Creator): Promise<Inventory> {
    const posts = (await this.prisma.post.findMany({
      where: { creatorId: creator.id },
      include: { media: { include: { mediaAsset: true }, orderBy: { sortOrder: "asc" } } },
      orderBy: { createdAt: "asc" },
    })) as PostWithMedia[];
    const spaceUris = new Set(
      (await this.prisma.audienceSpace.findMany({ where: { creatorId: creator.id }, select: { spaceUri: true } })).map(
        (s) => s.spaceUri,
      ),
    );
    const classes = new Map<string, PostClass>();
    for (const post of posts) classes.set(post.id, classify(post, spaceUris));

    // Audiences each asset is attached to, across legacy gated posts.
    const audiencesByAsset = new Map<string, Set<string>>();
    for (const post of posts) {
      if (classes.get(post.id) !== "legacy") continue;
      for (const { mediaAsset } of post.media) {
        const set = audiencesByAsset.get(mediaAsset.id) ?? new Set<string>();
        set.add(audienceKey(post));
        audiencesByAsset.set(mediaAsset.id, set);
      }
    }

    const desired: DesiredItem[] = [];
    const mediaItems = new Map<string, DesiredItem>();
    const legacyMedia = { count: 0, bytes: 0 };
    for (const post of posts) {
      if (classes.get(post.id) !== "legacy") continue;
      const audience: ContentKeyAudience = post.visibility === "TIER" ? "TIER" : "SUBSCRIBERS";
      const minimumTierId = audience === "TIER" ? post.minimumTierId : null;
      const mediaHashes: string[] = [];
      let blockedReason: string | null = audience === "TIER" && !minimumTierId ? "tier-missing" : null;
      for (const { mediaAsset: asset } of post.media) {
        let item = mediaItems.get(asset.id);
        if (!item) {
          legacyMedia.count++;
          legacyMedia.bytes += asset.size;
          item = {
            kind: "media",
            sourceId: asset.id,
            audience,
            minimumTierId,
            sourceHash: mediaSourceHash(asset),
            blockedReason: mediaBlockedReason(asset, audiencesByAsset.get(asset.id)?.size ?? 0),
          };
          mediaItems.set(asset.id, item);
          desired.push(item);
        }
        mediaHashes.push(item.sourceHash);
        if (item.blockedReason) blockedReason ??= "media-blocked";
      }
      desired.push({
        kind: "post",
        sourceId: post.id,
        audience,
        minimumTierId,
        sourceHash: postSourceHash(post, audience, minimumTierId, mediaHashes),
        blockedReason,
      });
    }
    return { creator, posts, classes, desired, legacyMedia };
  }

  private report(inventory: Inventory, items: readonly SpacesMigrationItem[]): CreatorMigrationReport {
    const report = emptyReport(inventory.creator.did);
    for (const c of inventory.classes.values()) report.posts[c]++;
    report.legacyMedia = inventory.legacyMedia;
    const byKey = new Map(items.map((i) => [`${i.kind}:${i.sourceId}`, i]));
    const wanted = new Set<string>();
    const audiences = new Set<string>();
    for (const d of inventory.desired) {
      const key = `${d.kind}:${d.sourceId}`;
      wanted.add(key);
      if (d.blockedReason) {
        report.plan.blocked[d.blockedReason] = (report.plan.blocked[d.blockedReason] ?? 0) + 1;
        continue;
      }
      audiences.add(`${d.audience}:${d.minimumTierId ?? ""}`);
      const item = byKey.get(key);
      if (!item || item.state === "REMOVED") report.plan.create++;
      else if (item.writtenHash !== d.sourceHash || item.state === "PENDING" || item.state === "FAILED") report.plan.rewrite++;
      else report.plan.unchanged++;
    }
    for (const item of items) {
      if (!wanted.has(`${item.kind}:${item.sourceId}`) && item.state !== "REMOVED" && item.targetCid) report.plan.remove++;
    }
    report.spacesToProvision = [...audiences].length;
    return report;
  }

  /** Stage 2: brings items in line with the desired set. */
  private async applyPlan(creator: Creator, migrationId: string, inventory: Inventory): Promise<void> {
    const items = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId },
      include: { audienceSpace: true },
    });
    const byKey = new Map(items.map((i) => [`${i.kind}:${i.sourceId}`, i]));
    const wanted = new Set<string>();

    for (const d of inventory.desired) {
      const key = `${d.kind}:${d.sourceId}`;
      wanted.add(key);
      const item = byKey.get(key);
      if (!item) {
        await this.prisma.spacesMigrationItem.create({
          data: {
            migrationId,
            kind: d.kind,
            sourceId: d.sourceId,
            sourceHash: d.sourceHash,
            state: d.blockedReason ? "BLOCKED" : "PENDING",
            blockedReason: d.blockedReason,
          },
        });
        continue;
      }
      // Its audience changed: the copy is in the wrong space. Remove it and
      // start the item over (new space, new rkey, new key).
      const space = item.audienceSpace;
      if (space && (space.audience !== d.audience || space.minimumTierId !== d.minimumTierId)) {
        if (item.targetCid && item.targetRkey) {
          await this.throttle(creator);
          await this.deps.spaceStore.deleteSpaceRecord(creator.did, space.spaceUri, {
            collection: collectionOf(item.kind as ItemKind),
            rkey: item.targetRkey,
          });
        }
        await this.prisma.spacesMigrationItem.update({
          where: { id: item.id },
          data: {
            ...RESET_TARGET,
            sourceHash: d.sourceHash,
            state: d.blockedReason ? "BLOCKED" : "PENDING",
            blockedReason: d.blockedReason,
          },
        });
        continue;
      }
      if (d.blockedReason) {
        await this.prisma.spacesMigrationItem.update({
          where: { id: item.id },
          data: {
            sourceHash: d.sourceHash,
            blockedReason: d.blockedReason,
            state: item.targetCid ? "REMOVE_PENDING" : "BLOCKED",
          },
        });
        continue;
      }
      const sourceChanged = item.sourceHash !== d.sourceHash;
      if (item.state === "FAILED") {
        // Stays FAILED (until --retry-failed) unless its source changed.
        if (sourceChanged) {
          await this.prisma.spacesMigrationItem.update({
            where: { id: item.id },
            data: { sourceHash: d.sourceHash, state: "PENDING", attempts: 0 },
          });
        }
        continue;
      }
      const stale = item.writtenHash !== d.sourceHash;
      const revive = item.state === "REMOVED" || item.state === "REMOVE_PENDING" || item.state === "BLOCKED";
      if (stale || revive) {
        await this.prisma.spacesMigrationItem.update({
          where: { id: item.id },
          data: { sourceHash: d.sourceHash, blockedReason: null, state: "PENDING" },
        });
      }
    }

    for (const item of items) {
      if (wanted.has(`${item.kind}:${item.sourceId}`) || item.state === "REMOVED") continue;
      await this.prisma.spacesMigrationItem.update({
        where: { id: item.id },
        data: { state: item.targetCid ? "REMOVE_PENDING" : "REMOVED", blockedReason: null },
      });
    }
  }

  /** Stage 3: the space for every item that needs one; the rkey and URI with it. */
  private async provision(creator: Creator, migrationId: string, inventory: Inventory): Promise<void> {
    const desired = new Map(inventory.desired.map((d) => [`${d.kind}:${d.sourceId}`, d]));
    const items = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, state: "PENDING", audienceSpaceId: null },
    });
    for (const item of items) {
      const d = desired.get(`${item.kind}:${item.sourceId}`);
      if (!d) continue;
      await this.throttle(creator);
      const space = await ensureAudienceSpace(this.prisma, this.deps.spaceStore, this.deps.managingApp, {
        creatorId: creator.id,
        creatorDid: creator.did,
        audience: d.audience,
        minimumTierId: d.minimumTierId,
      });
      const rkey = item.targetRkey ?? nextTid();
      await this.prisma.spacesMigrationItem.update({
        where: { id: item.id },
        data: {
          audienceSpaceId: space.id,
          targetRkey: rkey,
          targetUri: spaceRecordUri(space.spaceUri, creator.did, collectionOf(item.kind as ItemKind), rkey),
        },
      });
    }
  }

  /** Stage 4. Returns how many items were written. */
  private async copy(creator: Creator, migrationId: string): Promise<number> {
    let written = 0;
    const media = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, kind: "media", state: "PENDING" },
      include: { audienceSpace: true },
      orderBy: { createdAt: "asc" },
    });
    for (const item of media) {
      if (await this.attempt(item, () => this.copyMedia(creator, item, item.audienceSpace!))) written++;
    }
    const posts = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, kind: "post", state: "PENDING" },
      include: { audienceSpace: true },
      orderBy: { createdAt: "asc" },
    });
    for (const item of posts) {
      if (await this.attempt(item, () => this.copyPost(creator, migrationId, item, item.audienceSpace!))) written++;
    }
    return written;
  }

  /** One try at an item; counts and records a failure. Rate limits stop the creator's pass. */
  private async attempt(item: SpacesMigrationItem, fn: () => Promise<boolean>): Promise<boolean> {
    try {
      return await fn();
    } catch (error) {
      if (isRateLimit(error)) throw new RateLimitedError(`rate limited by the PDS: ${message(error)}`);
      const attempts = item.attempts + 1;
      await this.prisma.spacesMigrationItem.update({
        where: { id: item.id },
        data: { attempts, lastError: message(error), state: attempts >= this.maxAttempts ? "FAILED" : "PENDING" },
      });
      this.log("warn", "space migration item failed", { itemId: item.id, kind: item.kind, attempts, error: message(error) });
      return false;
    }
  }

  /** The item's content key, generated and persisted once, before its first write. */
  private async contentKey(item: SpacesMigrationItem): Promise<{ key: Buffer; algorithm: string; wrappedKey: string }> {
    if (item.wrappedKey) {
      return { key: this.deps.crypto.unwrapKey(item.wrappedKey), algorithm: item.algorithm!, wrappedKey: item.wrappedKey };
    }
    const key = this.deps.crypto.generateContentKey();
    const wrappedKey = this.deps.crypto.wrapKey(key);
    const algorithm = "AES-256-GCM";
    await this.prisma.spacesMigrationItem.update({ where: { id: item.id }, data: { wrappedKey, algorithm } });
    return { key, algorithm, wrappedKey };
  }

  private async copyMedia(creator: Creator, item: SpacesMigrationItem, space: AudienceSpace): Promise<boolean> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { id: item.sourceId } });
    if (!asset || mediaSourceHash(asset) !== item.sourceHash) return false; // changed: replanned next run
    const bytes = await this.deps.readMediaBytes(asset.storageKey);
    if (bytes.length !== asset.size) throw new Error("object size differs from the asset row");
    const { key } = await this.contentKey(item);
    const enc = this.deps.crypto.encryptBytes(bytes, key);
    await this.throttle(creator);
    const uploaded = await this.deps.spaceStore.uploadBlob(creator.did, Buffer.from(enc.ciphertext, "base64"), "application/octet-stream");
    await this.throttle(creator);
    const result = await this.deps.spaceStore.putSpaceRecord(creator.did, space.spaceUri, {
      collection: NSID.media,
      rkey: item.targetRkey!,
      record: {
        $type: NSID.media,
        blob: uploaded.blob,
        mimeType: asset.mimeType,
        size: bytes.length,
        ...(asset.width ? { width: asset.width } : {}),
        ...(asset.height ? { height: asset.height } : {}),
        ...(asset.duration !== null ? { duration: asset.duration } : {}),
        encryption: { algorithm: enc.algorithm, keyRef: item.targetUri!, iv: enc.iv },
        createdAt: asset.createdAt.toISOString(),
      },
    });
    if (result.uri !== item.targetUri) throw new Error("PDS reported a different URI for the media record");
    await this.prisma.spacesMigrationItem.update({
      where: { id: item.id },
      data: {
        state: "WRITTEN",
        targetCid: result.cid,
        blobCid: uploaded.cid,
        writtenHash: item.sourceHash,
        contentHash: sha256(bytes),
        writtenAt: this.now(),
        lastError: null,
      },
    });
    return true;
  }

  private async copyPost(
    creator: Creator,
    migrationId: string,
    item: SpacesMigrationItem,
    space: AudienceSpace,
  ): Promise<boolean> {
    const before = await this.readLegacyPost(item.sourceId);
    if (!before) return false; // gone: replanned (and removed) next run
    const mediaItems = await this.mediaItemsFor(migrationId, before);
    if (!mediaItems) return false; // an attachment isn't copied yet
    const hash = postSourceHash(before, space.audience, space.minimumTierId, mediaItems.map((m) => m.sourceHash!));
    if (hash !== item.sourceHash) return false; // changed since planning

    const { key } = await this.contentKey(item);
    const enc = this.deps.crypto.encryptText(before.text, key);
    await this.throttle(creator);
    const result = await this.deps.spaceStore.putSpaceRecord(creator.did, space.spaceUri, {
      collection: NSID.post,
      rkey: item.targetRkey!,
      record: {
        $type: NSID.post,
        text: "",
        visibility: space.audience === "TIER" ? "tier" : "subscribers",
        createdAt: before.createdAt.toISOString(),
        sourceApp: this.deps.sourceApp,
        ...(mediaItems.length > 0 ? { media: mediaItems.map((m) => ({ uri: m.targetUri!, cid: m.targetCid! })) } : {}),
        encryptedBody: { algorithm: enc.algorithm, keyRef: item.targetUri!, iv: enc.iv, ciphertext: enc.ciphertext },
      },
    });
    if (result.uri !== item.targetUri) throw new Error("PDS reported a different URI for the post record");

    // Re-read: the creator may have edited or deleted it while we wrote.
    const after = await this.readLegacyPost(item.sourceId);
    if (!after) {
      await this.prisma.spacesMigrationItem.update({
        where: { id: item.id },
        data: { state: "REMOVE_PENDING", targetCid: result.cid, writtenHash: null, lastError: null },
      });
      await this.removeOne(creator, { ...item, targetCid: result.cid, audienceSpace: space });
      return false;
    }
    const afterMedia = await this.mediaItemsFor(migrationId, after);
    const afterHash = afterMedia
      ? postSourceHash(after, space.audience, space.minimumTierId, afterMedia.map((m) => m.sourceHash!))
      : null;
    const stale = afterHash !== hash;
    await this.prisma.spacesMigrationItem.update({
      where: { id: item.id },
      data: {
        state: stale ? "PENDING" : "WRITTEN",
        targetCid: result.cid,
        writtenHash: stale ? null : hash,
        contentHash: sha256(before.text),
        encryptedBody: { algorithm: enc.algorithm, iv: enc.iv, ciphertext: enc.ciphertext },
        writtenAt: this.now(),
        lastError: stale ? "source changed during copy" : null,
      },
    });
    return !stale;
  }

  /** The post if it is still legacy gated content, else null. */
  private async readLegacyPost(postId: string): Promise<PostWithMedia | null> {
    const post = (await this.prisma.post.findUnique({
      where: { id: postId },
      include: { media: { include: { mediaAsset: true }, orderBy: { sortOrder: "asc" } } },
    })) as PostWithMedia | null;
    return post && classify(post, new Set()) === "legacy" && !post.accessPolicyUri?.startsWith("at:space/") ? post : null;
  }

  /** The written media items for a post's attachments, in order, or null if any isn't written. */
  private async mediaItemsFor(migrationId: string, post: PostWithMedia): Promise<SpacesMigrationItem[] | null> {
    const out: SpacesMigrationItem[] = [];
    for (const { mediaAsset } of post.media) {
      const m = await this.prisma.spacesMigrationItem.findUnique({
        where: { migrationId_kind_sourceId: { migrationId, kind: "media", sourceId: mediaAsset.id } },
      });
      if (!m || !["WRITTEN", "VERIFIED"].includes(m.state) || !m.targetCid || m.writtenHash !== m.sourceHash) return null;
      out.push(m);
    }
    return out;
  }

  /** Stage 5: deletes copies whose source is gone. Posts first, so no live record references removed media. */
  private async removeStale(creator: Creator, migrationId: string): Promise<number> {
    let removed = 0;
    const items = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, state: "REMOVE_PENDING" },
      include: { audienceSpace: true },
    });
    items.sort((a, b) => (a.kind === b.kind ? 0 : a.kind === "post" ? -1 : 1));
    for (const item of items) {
      const ok = await this.attempt(item, async () => {
        await this.removeOne(creator, item);
        return true;
      });
      if (ok) removed++;
    }
    return removed;
  }

  private async removeOne(creator: Creator, item: SpacesMigrationItem & { audienceSpace: AudienceSpace | null }): Promise<void> {
    if (item.targetCid && item.targetRkey && item.audienceSpace) {
      await this.throttle(creator);
      await this.deps.spaceStore.deleteSpaceRecord(creator.did, item.audienceSpace.spaceUri, {
        collection: collectionOf(item.kind as ItemKind),
        rkey: item.targetRkey,
      });
    }
    await this.prisma.spacesMigrationItem.update({
      where: { id: item.id },
      data: {
        ...RESET_TARGET,
        audienceSpaceId: item.audienceSpaceId,
        targetRkey: item.targetRkey,
        targetUri: item.targetUri,
        state: item.blockedReason ? "BLOCKED" : "REMOVED",
        lastError: null,
      },
    });
  }

  /**
   * Stage 6: reads every space this migration wrote to back through a
   * verified snapshot and checks each copy against its source.
   */
  private async verify(
    creator: Creator,
    migrationId: string,
  ): Promise<{ verified: number; verifyMismatches: number; unexpectedRecords: number }> {
    const items = await this.prisma.spacesMigrationItem.findMany({
      where: { migrationId, state: { in: ["WRITTEN", "VERIFIED"] } },
      include: { audienceSpace: true },
    });
    const spaces = new Map<string, AudienceSpace>();
    for (const i of items) if (i.audienceSpace) spaces.set(i.audienceSpace.id, i.audienceSpace);
    const known = new Set(items.map((i) => i.targetUri));
    let verified = 0;
    let verifyMismatches = 0;
    let unexpectedRecords = 0;

    for (const space of spaces.values()) {
      const pulled = await this.deps.puller.pull({
        spaceUri: space.spaceUri,
        authorityDid: creator.did,
        repoDid: creator.did,
        lookup: async () => null,
      });
      const records = new Map<string, PulledSpaceRecord>();
      if (pulled.type === "snapshot") {
        for (const r of pulled.records) records.set(spaceRecordUri(space.spaceUri, creator.did, r.collection, r.rkey), r);
      }
      // Records here that are neither ours nor step 03 space posts/media.
      let unexpectedHere = 0;
      for (const uri of records.keys()) {
        if (known.has(uri)) continue;
        const owned =
          (await this.prisma.post.count({ where: { sourceUri: uri } })) +
          (await this.prisma.mediaAsset.count({ where: { sourceUri: uri } }));
        if (owned === 0) unexpectedHere++;
      }
      if (unexpectedHere > 0) {
        unexpectedRecords += unexpectedHere;
        this.log("warn", "unexpected records in an audience space", { spaceUri: space.spaceUri, count: unexpectedHere });
      }

      for (const item of items.filter((i) => i.audienceSpaceId === space.id)) {
        const problem = await this.checkItem(creator, migrationId, item, space, records.get(item.targetUri!));
        if (problem) {
          verifyMismatches++;
          await this.prisma.spacesMigrationItem.update({
            where: { id: item.id },
            data: { state: "PENDING", writtenHash: null, verifiedAt: null, lastError: `verify: ${problem}` },
          });
          this.log("warn", "space migration copy failed verification", { itemId: item.id, kind: item.kind, problem });
        } else {
          verified++;
          if (item.state !== "VERIFIED") {
            await this.prisma.spacesMigrationItem.update({
              where: { id: item.id },
              data: { state: "VERIFIED", verifiedAt: this.now(), lastError: null },
            });
          }
        }
      }
    }
    return { verified, verifyMismatches, unexpectedRecords };
  }

  /** Null if the copy matches its source, else what doesn't. */
  private async checkItem(
    creator: Creator,
    migrationId: string,
    item: SpacesMigrationItem,
    space: AudienceSpace,
    record: PulledSpaceRecord | undefined,
  ): Promise<string | null> {
    if (!record) return "missing";
    if (record.cid !== item.targetCid) return "cid-mismatch";
    if (space.status !== "ACTIVE" || space.managingApp !== this.deps.managingApp) return "space-policy";
    const key = this.deps.crypto.unwrapKey(item.wrappedKey!);
    const v = record.value;

    if (item.kind === "media") {
      const asset = await this.prisma.mediaAsset.findUnique({ where: { id: item.sourceId } });
      if (!asset || mediaSourceHash(asset) !== item.writtenHash) return "source-changed";
      const encryption = v.encryption as { algorithm?: string; keyRef?: string; iv?: string } | undefined;
      if (encryption?.keyRef !== item.targetUri) return "key-ref";
      if (v.mimeType !== asset.mimeType || v.size !== asset.size) return "fields";
      const blobRef = blobCidOf(v.blob);
      if (blobRef !== item.blobCid) return "blob-ref";
      const ciphertext = await this.deps.blobReader.getBlob({
        spaceUri: space.spaceUri,
        authorityDid: creator.did,
        repoDid: creator.did,
        cid: item.blobCid!,
      });
      const plain = attemptDecrypt(() =>
        this.deps.crypto.decryptBytes(
          { algorithm: encryption.algorithm ?? "", iv: encryption.iv ?? "", ciphertext: Buffer.from(ciphertext).toString("base64") },
          key,
        ),
      );
      if (plain === null) return "decrypt-failed";
      return sha256(plain) === item.contentHash ? null : "bytes-hash";
    }

    const post = await this.readLegacyPost(item.sourceId);
    if (!post) return "source-gone";
    const audience: ContentKeyAudience = post.visibility === "TIER" ? "TIER" : "SUBSCRIBERS";
    if (space.audience !== audience || space.minimumTierId !== (audience === "TIER" ? post.minimumTierId : null)) {
      return "audience";
    }
    const mediaItems = await this.mediaItemsFor(migrationId, post);
    if (!mediaItems) return "media-not-copied";
    if (postSourceHash(post, space.audience, space.minimumTierId, mediaItems.map((m) => m.sourceHash!)) !== item.writtenHash) {
      return "source-changed";
    }
    const body = v.encryptedBody as { algorithm?: string; keyRef?: string; iv?: string; ciphertext?: string } | undefined;
    if (body?.keyRef !== item.targetUri) return "key-ref";
    // The ciphertext cutover will cache for serving must be what the space holds.
    const written = item.encryptedBody as { iv?: string; ciphertext?: string } | null;
    if (!written || written.iv !== body.iv || written.ciphertext !== body.ciphertext) return "body-cache";
    if (v.visibility !== (audience === "TIER" ? "tier" : "subscribers")) return "fields";
    if (v.createdAt !== post.createdAt.toISOString()) return "fields";
    const refs = Array.isArray(v.media) ? (v.media as Array<{ uri?: string; cid?: string }>) : [];
    const expected = mediaItems.map((m) => `${m.targetUri}#${m.targetCid}`);
    if (refs.map((r) => `${r.uri}#${r.cid}`).join("|") !== expected.join("|")) return "attachments";
    const text = attemptDecrypt(() =>
      this.deps.crypto.decryptText({ algorithm: body.algorithm ?? "", iv: body.iv ?? "", ciphertext: body.ciphertext ?? "" }, key),
    );
    if (text === null) return "decrypt-failed";
    return sha256(text) === sha256(post.text) ? null : "body-hash";
  }

  private async itemCounts(migrationId: string): Promise<Record<string, number>> {
    const rows = await this.prisma.spacesMigrationItem.groupBy({ by: ["state"], where: { migrationId }, _count: true });
    return Object.fromEntries(rows.map((r) => [r.state, r._count]));
  }

  /** Per-host spacing of PDS writes. */
  private async throttle(creator: Creator): Promise<void> {
    if (this.writeIntervalMs <= 0) return;
    const host = creator.pdsUrl ? new URL(creator.pdsUrl).host : "unknown";
    const wait = (this.lastWriteByHost.get(host) ?? 0) + this.writeIntervalMs - Date.now();
    if (wait > 0) await new Promise((resolve) => setTimeout(resolve, wait));
    this.lastWriteByHost.set(host, Date.now());
  }
}

const RESET_TARGET = {
  audienceSpaceId: null,
  targetRkey: null,
  targetUri: null,
  targetCid: null,
  blobCid: null,
  algorithm: null,
  wrappedKey: null,
  writtenHash: null,
  contentHash: null,
  encryptedBody: Prisma.DbNull,
  writtenAt: null,
  verifiedAt: null,
} as const;

function emptyReport(did: string): CreatorMigrationReport {
  return {
    did,
    posts: { legacy: 0, "in-space": 0, "poc-public-repo": 0, public: 0, deleted: 0 },
    legacyMedia: { count: 0, bytes: 0 },
    plan: { create: 0, rewrite: 0, unchanged: 0, remove: 0, blocked: {} },
    spacesToProvision: 0,
  };
}

function classify(post: Post, spaceUris: ReadonlySet<string>): PostClass {
  if (post.deletedAt) return "deleted";
  if (post.visibility === "PUBLIC") return "public";
  if (post.accessPolicyUri && (spaceUris.has(post.accessPolicyUri) || post.accessPolicyUri.startsWith("at:space/"))) {
    return "in-space";
  }
  if (!post.isAuthoritative) return "poc-public-repo";
  return "legacy";
}

function audienceKey(post: Post): string {
  return post.visibility === "TIER" ? `TIER:${post.minimumTierId ?? ""}` : "SUBSCRIBERS";
}

function mediaBlockedReason(asset: MediaAsset, audienceCount: number): string | null {
  if (asset.status !== "READY") return "media-not-ready";
  if (asset.size > MAX_SPACE_MEDIA_PLAINTEXT_BYTES) return "media-too-large";
  if (asset.sourceUri) return "media-already-published";
  if (audienceCount > 1) return "media-shared-across-audiences";
  return null;
}

/** Storage keys are never reused, so the object's bytes are fixed by its row. */
function mediaSourceHash(asset: MediaAsset): string {
  return sha256(
    JSON.stringify([asset.storageKey, asset.size, asset.mimeType, asset.width, asset.height, asset.duration, asset.createdAt.toISOString()]),
  );
}

function postSourceHash(post: Post, audience: ContentKeyAudience, minimumTierId: string | null, mediaHashes: string[]): string {
  return sha256(JSON.stringify([post.text, audience, minimumTierId, post.createdAt.toISOString(), mediaHashes]));
}

function collectionOf(kind: ItemKind): string {
  return kind === "post" ? NSID.post : NSID.media;
}

function blobCidOf(blob: unknown): string | null {
  const b = blob as { ref?: { $link?: string; toString?: () => string } } | null;
  if (!b?.ref) return null;
  return typeof b.ref.$link === "string" ? b.ref.$link : (b.ref.toString?.() ?? null);
}

/** GCM authentication failure means the stored ciphertext is not what we wrote. */
function attemptDecrypt<T>(fn: () => T): T | null {
  try {
    return fn();
  } catch {
    return null;
  }
}

function sha256(data: string | Uint8Array): string {
  return createHash("sha256").update(data).digest("hex");
}

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRateLimit(error: unknown): boolean {
  const e = error as { status?: number; statusCode?: number; error?: string; message?: string } | null;
  return e?.status === 429 || e?.statusCode === 429 || e?.error === "RateLimitExceeded" || /rate.?limit/i.test(e?.message ?? "");
}
