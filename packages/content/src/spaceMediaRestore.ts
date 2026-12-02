import { spaceRecordUri, type PulledSpaceRecord, type SpaceBlobReader, type SpaceRepoPuller } from "@foryour-fans/atproto";
import type { PrismaClient } from "@foryour-fans/database";

/**
 * Spaces step 06d: put space media back into app object storage.
 *
 * App storage holds the only plaintext copy of an asset, and serves fans.
 * If it is lost (or for a rebuild without it), every asset whose encrypted
 * copy lives in an audience space can be recovered from the space: a
 * verified snapshot gives the media record (its IV), `getBlob` the
 * ciphertext, and the asset's `ContentKey` the key. The decrypted bytes must
 * match the asset's recorded size before anything is written.
 *
 * Without `execute`, reports what it would restore and writes nothing. An
 * object already present at the right size is left alone. Never deletes.
 * Reports counts per creator, never bytes or keys.
 */
export interface SpaceMediaRestoreDeps {
  puller: SpaceRepoPuller;
  blobReader: SpaceBlobReader;
  unwrapKey(wrapped: string): Buffer;
  decryptBytes(payload: { algorithm: string; iv: string; ciphertext: string }, key: Buffer): Uint8Array;
  /** Throws or returns null when the object is missing. */
  readMediaBytes(storageKey: string): Promise<Uint8Array | null>;
  writeMediaBytes(storageKey: string, bytes: Uint8Array, mimeType: string): Promise<void>;
  log?: (level: "info" | "warn" | "error", message: string, context: Record<string, unknown>) => void;
}

export type MediaRestoreOutcome =
  | "present"
  | "would-restore"
  | "restored"
  | "no-record"
  | "no-key"
  | "unreadable-space"
  | "decrypt-failed"
  | "size-mismatch";

export interface CreatorMediaRestoreReport {
  did: string;
  assets: number;
  outcomes: Partial<Record<MediaRestoreOutcome, number>>;
}

export class SpaceMediaRestorer {
  private readonly log: NonNullable<SpaceMediaRestoreDeps["log"]>;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: SpaceMediaRestoreDeps,
  ) {
    this.log = deps.log ?? (() => {});
  }

  async restore(options: { creatorDids: readonly string[]; execute: boolean }): Promise<CreatorMediaRestoreReport[]> {
    const reports: CreatorMediaRestoreReport[] = [];
    for (const did of options.creatorDids) reports.push(await this.restoreCreator(did, options.execute));
    return reports;
  }

  private async restoreCreator(did: string, execute: boolean): Promise<CreatorMediaRestoreReport> {
    const report: CreatorMediaRestoreReport = { did, assets: 0, outcomes: {} };
    const count = (o: MediaRestoreOutcome) => (report.outcomes[o] = (report.outcomes[o] ?? 0) + 1);
    const creator = await this.prisma.creator.findUnique({ where: { did } });
    if (!creator) return report;

    const spaces = await this.prisma.audienceSpace.findMany({ where: { creatorId: creator.id, status: "ACTIVE" } });
    const records = new Map<string, PulledSpaceRecord>();
    const unreadable = new Set<string>();
    for (const space of spaces) {
      try {
        const pulled = await this.deps.puller.pull({ spaceUri: space.spaceUri, authorityDid: did, repoDid: did, lookup: async () => null });
        if (pulled.type === "snapshot") {
          for (const r of pulled.records) records.set(spaceRecordUri(space.spaceUri, did, r.collection, r.rkey), r);
        }
      } catch (error) {
        unreadable.add(space.spaceUri);
        this.log("warn", "media restore could not read a space", { spaceUri: space.spaceUri, error: String(error) });
      }
    }

    const assets = await this.prisma.mediaAsset.findMany({
      where: { creatorId: creator.id, encrypted: true, pdsBlobCid: { not: null }, sourceUri: { startsWith: "at:space/" } },
      orderBy: { createdAt: "asc" },
    });
    for (const asset of assets) {
      report.assets++;
      const space = spaces.find((s) => asset.sourceUri!.startsWith(`${s.spaceUri}/`));
      if (!space || unreadable.has(space.spaceUri)) {
        count("unreadable-space");
        continue;
      }
      let stored: Uint8Array | null = null;
      try {
        stored = await this.deps.readMediaBytes(asset.storageKey);
      } catch {
        stored = null;
      }
      if (stored && stored.length === asset.size) {
        count("present");
        continue;
      }
      const record = records.get(asset.sourceUri!);
      if (!record) {
        count("no-record");
        continue;
      }
      const key = await this.prisma.contentKey.findUnique({ where: { subjectUri: asset.sourceUri! } });
      if (!key) {
        count("no-key");
        continue;
      }
      let plain: Uint8Array;
      try {
        const encryption = record.value.encryption as { algorithm?: string; iv?: string } | undefined;
        const blob = await this.deps.blobReader.getBlob({ spaceUri: space.spaceUri, authorityDid: did, repoDid: did, cid: asset.pdsBlobCid! });
        plain = this.deps.decryptBytes(
          { algorithm: encryption?.algorithm ?? "", iv: encryption?.iv ?? "", ciphertext: Buffer.from(blob).toString("base64") },
          this.deps.unwrapKey(key.wrappedKey),
        );
      } catch {
        count("decrypt-failed");
        continue;
      }
      if (plain.length !== asset.size) {
        count("size-mismatch");
        continue;
      }
      if (!execute) {
        count("would-restore");
        continue;
      }
      await this.deps.writeMediaBytes(asset.storageKey, plain, asset.mimeType);
      count("restored");
    }
    this.log("info", "space media restore finished", { did, execute, assets: report.assets, ...report.outcomes });
    return report;
  }
}
