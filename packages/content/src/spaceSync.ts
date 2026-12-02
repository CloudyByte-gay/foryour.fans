import { Prisma, type AudienceSpace, type PrismaClient, type SpaceRecordCopy, type SpaceRepoSync } from "@foryour-fans/database";
import { NSID } from "@foryour-fans/lexicons";
import { spaceBodyCacheOf, toSpaceBodyCacheJson } from "./spaceBodies.js";
import { spaceRecordUri, type SpaceRepoPull, type SpaceRepoPuller } from "@foryour-fans/atproto";

/**
 * Spaces step 03c: the private sync worker (docs/spaces-implementation.md).
 *
 * Keeps a verified copy of each ACTIVE audience space's creator repo and
 * reconciles the Postgres index with it. `AtprotoSpacesContentRepository`
 * already writes rows at publish time, so the worker's job is the drift:
 *
 * - a record deleted on the PDS (by another client, or a retract whose DB
 *   write failed) → the post is soft-deleted and its key dropped, or the
 *   media asset's space pointers and key are cleared;
 * - a record whose CID changed → `sourceCid` follows it;
 * - a post record with no row but whose content key we still hold →
 *   the row is recreated (the only rebuild possible: the key lives only in
 *   our database, so a record without one stays unreadable and is skipped).
 *
 * Pulls go through `SpaceReader.pullRepo`: incremental from our stored head
 * (rev + LtHash state), every op checked against the CIDs we hold; a full,
 * verified snapshot on the first pull or when incremental sync fails. A pull
 * that throws changes nothing: transient failures never imply deletion.
 *
 * Every change waits `graceMs` before it is applied. A publish writes the
 * PDS record before its row, and an edit retracts the old record before
 * moving the row to the new one; acting inside that window would race them.
 * After the grace period the worker re-reads the row, so a finished edit
 * (row now on the new URI) is left alone.
 *
 * Polling only: no `notifySpaceUpdate` registration yet. Single replica, like
 * the Jetstream ingester; a second one is caught by the head's rev guard and
 * gives up its pass rather than interleaving.
 */
export interface AudienceSpaceSyncerDeps {
  puller: SpaceRepoPuller;
  /** How long a change waits before it is applied. */
  graceMs: number;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, context: Record<string, unknown>) => void;
}

export interface SpaceSyncResult {
  spaceUri: string;
  repoDid: string;
  ok: boolean;
  pullType?: SpaceRepoPull["type"];
  error?: string;
  /** Changes applied to the index this pass (incl. no-op confirmations). */
  applied: number;
  /** Changes still inside the grace period. */
  pending: number;
  /** Records seen but not indexable (reason in `SpaceRecordCopy.skipReason`). */
  skipped: number;
}

/** Fields the applier needs from a live record, kept until it is applied. */
interface PendingSummary {
  createdAt?: string;
  keyRef?: string;
  media?: string[];
  /** The post's encryptedBody, for Post.spaceBodyCache (step 05). Ciphertext only. */
  encryptedBody?: { algorithm: string; iv: string; ciphertext: string };
}

type Outcome = "applied" | "pending" | { skip: string };

export class SpaceSyncConflictError extends Error {
  constructor(spaceUri: string) {
    super(`Another sync advanced ${spaceUri} first; this pass gave up.`);
    this.name = "SpaceSyncConflictError";
  }
}

export class AudienceSpaceSyncer {
  private readonly puller: SpaceRepoPuller;
  private readonly graceMs: number;
  private readonly now: () => Date;
  private readonly log: NonNullable<AudienceSpaceSyncerDeps["log"]>;

  constructor(
    private readonly prisma: PrismaClient,
    deps: AudienceSpaceSyncerDeps,
  ) {
    this.puller = deps.puller;
    this.graceMs = deps.graceMs;
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  /**
   * One pass over every ACTIVE audience space, optionally only those whose
   * authority is in `creatorDids` (the cohort). `full` discards our heads
   * and re-reads every repo in full: the rebuild path.
   */
  async syncAll(options: { creatorDids?: readonly string[]; full?: boolean } = {}): Promise<SpaceSyncResult[]> {
    const spaces = await this.prisma.audienceSpace.findMany({
      where: {
        status: "ACTIVE",
        ...(options.creatorDids ? { authorityDid: { in: [...options.creatorDids] } } : {}),
      },
      orderBy: { createdAt: "asc" },
    });
    const results: SpaceSyncResult[] = [];
    for (const space of spaces) {
      results.push(await this.syncSpace(space, { full: options.full }));
    }
    return results;
  }

  async syncSpace(space: AudienceSpace, options: { full?: boolean } = {}): Promise<SpaceSyncResult> {
    const repoDid = space.authorityDid;
    const result: SpaceSyncResult = { spaceUri: space.spaceUri, repoDid, ok: false, applied: 0, pending: 0, skipped: 0 };
    const sync = await this.prisma.spaceRepoSync.upsert({
      where: { audienceSpaceId_repoDid: { audienceSpaceId: space.id, repoDid } },
      create: { audienceSpaceId: space.id, repoDid },
      update: {},
    });
    const now = this.now();

    try {
      const head = !options.full && sync.rev && sync.state ? { rev: sync.rev, state: new Uint8Array(sync.state) } : undefined;
      const pulled = await this.puller.pull({
        spaceUri: space.spaceUri,
        authorityDid: space.authorityDid,
        repoDid,
        head,
        lookup: async (collection, rkey) =>
          (
            await this.prisma.spaceRecordCopy.findUnique({
              where: { repoSyncId_collection_rkey: { repoSyncId: sync.id, collection, rkey } },
              select: { cid: true },
            })
          )?.cid ?? null,
      });
      result.pullType = pulled.type;
      await this.recordPull(space, sync, pulled, now, options.full ?? false);
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      await this.prisma.spaceRepoSync.update({
        where: { id: sync.id },
        data: { lastAttemptAt: now, lastError: result.error, consecutiveFailures: { increment: 1 } },
      });
      this.log("warn", "space pull failed; index unchanged", { spaceUri: space.spaceUri, repoDid, error: result.error });
      return result;
    }

    try {
      Object.assign(result, await this.applyPending(space, sync.id, now));
      result.ok = true;
    } catch (error) {
      result.error = error instanceof Error ? error.message : String(error);
      await this.prisma.spaceRepoSync.update({ where: { id: sync.id }, data: { lastError: result.error } });
      this.log("error", "applying space changes failed", { spaceUri: space.spaceUri, error: result.error });
    }
    return result;
  }

  /** Stores the new head and our copy's changes, atomically, guarded by the old rev. */
  private async recordPull(
    space: AudienceSpace,
    sync: SpaceRepoSync,
    pulled: SpaceRepoPull,
    now: Date,
    reapply: boolean,
  ): Promise<void> {
    await this.prisma.$transaction(
      async (tx) => {
        const moved = await tx.spaceRepoSync.updateMany({
          where: { id: sync.id, rev: sync.rev },
          data: {
            rev: pulled.type === "empty" ? null : pulled.head.rev,
            state: pulled.type === "empty" ? null : Buffer.from(pulled.head.state),
            lastPullType: pulled.type,
            syncedAt: now,
            lastAttemptAt: now,
            lastError: null,
            consecutiveFailures: 0,
          },
        });
        if (moved.count !== 1) {
          throw new SpaceSyncConflictError(space.spaceUri);
        }
        const observe = (collection: string, rkey: string, cid: string | null, value?: Record<string, unknown>) =>
          this.observe(tx, space, sync, { collection, rkey, cid, value }, now, reapply);

        if (pulled.type === "changes") {
          for (const c of pulled.changes) await observe(c.collection, c.rkey, c.cid, c.value);
          return;
        }
        const existing = await tx.spaceRecordCopy.findMany({
          where: { repoSyncId: sync.id, cid: { not: null } },
          select: { collection: true, rkey: true },
        });
        const present = new Set<string>();
        if (pulled.type === "snapshot") {
          for (const r of pulled.records) {
            present.add(`${r.collection}/${r.rkey}`);
            await observe(r.collection, r.rkey, r.cid, r.value);
          }
        }
        // A snapshot is the whole repo: anything we hold that it lacks was
        // deleted. An empty repo drops our copy entirely.
        for (const e of existing) {
          if (!present.has(`${e.collection}/${e.rkey}`)) await observe(e.collection, e.rkey, null);
        }
      },
      { timeout: 60_000 },
    );
  }

  private async observe(
    tx: Prisma.TransactionClient,
    space: AudienceSpace,
    sync: SpaceRepoSync,
    change: { collection: string; rkey: string; cid: string | null; value?: Record<string, unknown> },
    now: Date,
    /** A full re-sync: re-apply unchanged records too (rebuilds missing rows). */
    reapply = false,
  ): Promise<void> {
    const key = { repoSyncId: sync.id, collection: change.collection, rkey: change.rkey };
    const existing = await tx.spaceRecordCopy.findUnique({ where: { repoSyncId_collection_rkey: key } });
    if (change.cid === null) {
      if (!existing || existing.cid === null) return;
      await tx.spaceRecordCopy.update({
        where: { id: existing.id },
        data: { cid: null, observedAt: now, appliedAt: null, skipReason: null, pending: Prisma.DbNull },
      });
      return;
    }
    const unchanged = existing?.cid === change.cid;
    if (unchanged && !reapply) {
      // A snapshot re-reading it: keep its grace clock and state.
      return;
    }
    const data = {
      cid: change.cid,
      // A re-sync of a record we had already applied needs no grace period:
      // backdate it so the applier acts on it in this pass.
      observedAt: unchanged && existing.appliedAt ? new Date(Math.min(existing.observedAt.getTime(), now.getTime() - this.graceMs)) : unchanged ? existing.observedAt : now,
      appliedAt: null,
      skipReason: null,
      pending: summarize(change.collection, change.value) as Prisma.InputJsonValue,
    };
    await tx.spaceRecordCopy.upsert({
      where: { repoSyncId_collection_rkey: key },
      create: { ...key, uri: spaceRecordUri(space.spaceUri, sync.repoDid, change.collection, change.rkey), ...data },
      update: data,
    });
  }

  private async applyPending(
    space: AudienceSpace,
    repoSyncId: string,
    now: Date,
  ): Promise<Pick<SpaceSyncResult, "applied" | "pending" | "skipped">> {
    const counts = { applied: 0, pending: 0, skipped: 0 };
    const copies = await this.prisma.spaceRecordCopy.findMany({
      where: { repoSyncId, appliedAt: null },
      orderBy: { observedAt: "asc" },
    });
    for (const copy of copies) {
      const ripe = now.getTime() - copy.observedAt.getTime() >= this.graceMs;
      const outcome = await this.applyOne(space, copy, ripe, now);
      if (outcome === "pending") {
        counts.pending++;
        continue;
      }
      if (copy.cid === null) {
        // A tombstone, now applied: our copy no longer holds the record.
        await this.prisma.spaceRecordCopy.delete({ where: { id: copy.id } });
        counts.applied++;
        continue;
      }
      const skipReason = outcome === "applied" ? null : outcome.skip;
      await this.prisma.spaceRecordCopy.update({
        where: { id: copy.id },
        data: { appliedAt: now, skipReason, pending: Prisma.DbNull },
      });
      if (skipReason) {
        counts.skipped++;
        this.log("warn", "space record not indexed", { uri: copy.uri, reason: skipReason });
      } else {
        counts.applied++;
      }
    }
    return counts;
  }

  private async applyOne(space: AudienceSpace, copy: SpaceRecordCopy, ripe: boolean, now: Date): Promise<Outcome> {
    switch (copy.collection) {
      case NSID.post:
        return copy.cid === null ? this.applyPostDelete(copy, ripe, now) : this.applyPost(space, copy, ripe, now);
      case NSID.media:
        return copy.cid === null ? this.applyMediaDelete(copy, ripe) : this.applyMedia(copy, ripe);
      default:
        return copy.cid === null ? "applied" : { skip: "unknown-collection" };
    }
  }

  private async applyPost(space: AudienceSpace, copy: SpaceRecordCopy, ripe: boolean, now: Date): Promise<Outcome> {
    const row = await this.prisma.post.findUnique({ where: { sourceUri: copy.uri } });
    const summary = (copy.pending ?? {}) as PendingSummary;
    const bodyCache = toSpaceBodyCacheJson(spaceBodyCacheOf(summary.encryptedBody, copy.cid!));
    if (row) {
      if (row.deletedAt) return { skip: "deleted-locally" };
      const cached = row.spaceBodyCache as { cid?: string } | null;
      if (row.sourceCid !== copy.cid || (bodyCache && cached?.cid !== copy.cid)) {
        await this.prisma.post.update({
          where: { id: row.id },
          data: { sourceCid: copy.cid, indexedAt: now, ...(bodyCache ? { spaceBodyCache: bodyCache } : {}) },
        });
      }
      return "applied";
    }
    // No row yet: most likely a publish still between its PDS write and its
    // row insert. Only after the grace period is it a missing row.
    if (!ripe) return "pending";
    // A step 04 migration copy, staged until cutover points the row at it.
    if (await this.isStagedMigrationCopy(copy.uri)) return "pending";

    if (summary.keyRef !== copy.uri) return { skip: "invalid-record" };
    const key = await this.prisma.contentKey.findUnique({ where: { subjectUri: copy.uri } });
    if (!key) return { skip: "no-content-key" };
    if (key.postId) return { skip: "key-bound-to-another-post" };

    const createdAt = summary.createdAt && !Number.isNaN(Date.parse(summary.createdAt)) ? new Date(summary.createdAt) : now;
    const assets = summary.media?.length
      ? await this.prisma.mediaAsset.findMany({ where: { sourceUri: { in: summary.media }, creatorId: space.creatorId } })
      : [];
    const byUri = new Map(assets.map((a) => [a.sourceUri, a]));
    await this.prisma.$transaction(async (tx) => {
      const post = await tx.post.create({
        data: {
          creatorId: space.creatorId,
          visibility: space.audience,
          minimumTierId: space.minimumTierId,
          text: "",
          sourceUri: copy.uri,
          sourceCid: copy.cid,
          canonicalUri: copy.uri,
          accessPolicyUri: space.spaceUri,
          isAuthoritative: false,
          indexedAt: now,
          createdAt,
          ...(bodyCache ? { spaceBodyCache: bodyCache } : {}),
        },
      });
      await tx.contentKey.update({ where: { id: key.id }, data: { postId: post.id } });
      let sortOrder = 0;
      for (const uri of summary.media ?? []) {
        const asset = byUri.get(uri);
        if (asset) await tx.postMedia.create({ data: { postId: post.id, mediaAssetId: asset.id, sortOrder: sortOrder++ } });
      }
    });
    this.log("info", "recreated a post row from its space record", { uri: copy.uri });
    return "applied";
  }

  private async isStagedMigrationCopy(uri: string): Promise<boolean> {
    const item = await this.prisma.spacesMigrationItem.findUnique({ where: { targetUri: uri }, select: { state: true } });
    return item !== null && item.state !== "REMOVED";
  }

  private async applyPostDelete(copy: SpaceRecordCopy, ripe: boolean, now: Date): Promise<Outcome> {
    if (!ripe) return "pending";
    // Re-read after the grace period: an edit has moved the row to its new
    // record by now, and our own deletes have already soft-deleted it.
    const row = await this.prisma.post.findUnique({ where: { sourceUri: copy.uri } });
    if (row && !row.deletedAt) {
      await this.prisma.$transaction([
        this.prisma.contentKey.deleteMany({ where: { postId: row.id } }),
        this.prisma.post.update({ where: { id: row.id }, data: { deletedAt: now } }),
      ]);
      this.log("info", "post deleted from its space; soft-deleted the row", { uri: copy.uri, postId: row.id });
    }
    return "applied";
  }

  private async applyMedia(copy: SpaceRecordCopy, ripe: boolean): Promise<Outcome> {
    const asset = await this.prisma.mediaAsset.findUnique({ where: { sourceUri: copy.uri } });
    if (asset) {
      if (asset.sourceCid !== copy.cid) {
        await this.prisma.mediaAsset.update({ where: { id: asset.id }, data: { sourceCid: copy.cid } });
      }
      return "applied";
    }
    if (!ripe || (await this.isStagedMigrationCopy(copy.uri))) return "pending";
    // Media rows can't be rebuilt from a record: the plaintext lives in app
    // object storage, keyed by a row we don't have.
    return { skip: "no-local-asset" };
  }

  private async applyMediaDelete(copy: SpaceRecordCopy, ripe: boolean): Promise<Outcome> {
    if (!ripe) return "pending";
    const asset = await this.prisma.mediaAsset.findUnique({ where: { sourceUri: copy.uri } });
    if (asset) {
      await this.prisma.$transaction([
        this.prisma.contentKey.deleteMany({ where: { subjectUri: copy.uri } }),
        this.prisma.mediaAsset.update({
          where: { id: asset.id },
          data: { sourceUri: null, sourceCid: null, pdsBlobCid: null, encrypted: false },
        }),
      ]);
      this.log("info", "media deleted from its space; cleared the asset's pointers", { uri: copy.uri, mediaAssetId: asset.id });
    }
    return "applied";
  }
}

/** Only what the applier reads: for a post, its fields and encrypted body; never a blob. */
function summarize(collection: string, value: Record<string, unknown> | undefined): PendingSummary {
  if (collection !== NSID.post || !value) return {};
  const body = value.encryptedBody as { keyRef?: unknown; algorithm?: unknown; iv?: unknown; ciphertext?: unknown } | undefined;
  const cache = spaceBodyCacheOf(body, "");
  const media = Array.isArray(value.media)
    ? value.media.flatMap((m: unknown) => {
        const uri = (m as { uri?: unknown } | null)?.uri;
        return typeof uri === "string" ? [uri] : [];
      })
    : [];
  return {
    ...(typeof value.createdAt === "string" ? { createdAt: value.createdAt } : {}),
    ...(typeof body?.keyRef === "string" ? { keyRef: body.keyRef } : {}),
    ...(media.length ? { media } : {}),
    ...(cache ? { encryptedBody: { algorithm: cache.algorithm, iv: cache.iv, ciphertext: cache.ciphertext } } : {}),
  };
}
