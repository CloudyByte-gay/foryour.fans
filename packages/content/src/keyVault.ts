import { createHash } from "node:crypto";
import type { KeyVaultStore } from "@foryour-fans/atproto";
import type { PrismaClient } from "@foryour-fans/database";
import {
  createKeyExport,
  generateRecoveryKeyPair,
  KeyExportError,
  openKeyExport,
  openRecoveryKey,
  recoveryKeyIdentity,
  recoveryKeyRecipient,
  sealRecoveryKey,
  type ExportedContentKey,
} from "@foryour-fans/media";

/**
 * The creator key vault (docs/creator-key-recovery.md, option B).
 *
 * A copy of every content key lives in the creator's own account, in a
 * personal space, so the creator can always read their own gated content
 * and a rebuilt foryour.fans can get keys back after losing them:
 *
 * - `setUp`: generate an X25519 recovery key, seal its private half under the
 *   creator's passphrase, write it to the vault, keep only the public half.
 *   The private half and the passphrase exist in memory for that one request,
 *   the same trust as the passphrase export: the server already holds every
 *   content key, so this gives the creator independence from us, not
 *   confidentiality from us.
 * - `sync`: seal each content key the vault doesn't have yet to the recovery
 *   public key (one record per key; sealing needs no secret), and with
 *   `prune`, remove vault records whose key we no longer hold.
 * - `restore`: with the passphrase, open the vault and put back every key
 *   our database lacks (e.g. after restoring an older backup). A full space
 *   sync then rebuilds the posts.
 *
 * The PDS host stores only sealed material.
 */
export interface CreatorKeyVaultDeps {
  store: KeyVaultStore;
  unwrapKey(wrapped: string): Buffer;
  wrapKey(raw: Buffer): string;
  /** scrypt cost for the sealed recovery key. Default 17; tests use 15. */
  scryptLogN?: number;
  now?: () => Date;
  log?: (level: "info" | "warn" | "error", message: string, context: Record<string, unknown>) => void;
}

export const MIN_VAULT_PASSPHRASE_LENGTH = 12;

export class KeyVaultNotSetUpError extends Error {
  constructor() {
    super("This creator has no key vault yet.");
    this.name = "KeyVaultNotSetUpError";
  }
}

export interface KeyVaultStatus {
  setUp: boolean;
  setUpAt: string | null;
  keys: number;
  /** Keys whose vault copy is sealed to the current recovery key. */
  inVault: number;
}

export interface KeyVaultSyncResult {
  written: number;
  deleted: number;
  total: number;
  failed: number;
}

export interface KeyVaultRestoreResult {
  inVault: number;
  restored: number;
  present: number;
  unreadable: number;
  /** TIER keys whose tier no longer exists here: not restored (it would widen access). */
  tierMissing: number;
}

/** The vault record key for a content key: derived from its subject, so writes and deletes are idempotent. */
export function vaultRkey(subjectUri: string): string {
  return `k${createHash("sha256").update(subjectUri, "utf8").digest("hex").slice(0, 40)}`;
}

export class CreatorKeyVault {
  private readonly now: () => Date;
  private readonly log: NonNullable<CreatorKeyVaultDeps["log"]>;

  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: CreatorKeyVaultDeps,
  ) {
    this.now = deps.now ?? (() => new Date());
    this.log = deps.log ?? (() => {});
  }

  async status(creatorId: string): Promise<KeyVaultStatus> {
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
    const keys = await this.prisma.contentKey.count({ where: { creatorId } });
    const inVault = creator.keyVaultPublicKey
      ? await this.prisma.contentKey.count({ where: { creatorId, vaultRecipient: creator.keyVaultPublicKey } })
      : 0;
    return { setUp: !!creator.keyVaultPublicKey, setUpAt: creator.keyVaultSetUpAt?.toISOString() ?? null, keys, inVault };
  }

  /**
   * Creates (or replaces) the creator's recovery key and fills the vault.
   * Replacing re-seals every key to the new recovery key; the old one then
   * opens nothing new.
   */
  async setUp(creatorId: string, passphrase: string): Promise<KeyVaultSyncResult> {
    if (passphrase.length < MIN_VAULT_PASSPHRASE_LENGTH) {
      throw new KeyExportError(`The passphrase must be at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`);
    }
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
    const pair = generateRecoveryKeyPair();
    try {
      const sealedKey = await sealRecoveryKey(pair, passphrase, { logN: this.deps.scryptLogN, createdAt: this.now() });
      await this.deps.store.ensureVault(creator.did);
      await this.deps.store.putRecoveryKey(creator.did, { sealedKey, createdAt: this.now().toISOString() });
      await this.prisma.creator.update({
        where: { id: creatorId },
        data: { keyVaultPublicKey: pair.publicKey.toString("base64"), keyVaultSetUpAt: this.now() },
      });
    } finally {
      pair.privateKey.fill(0);
    }
    this.log("info", "key vault set up", { creatorId });
    return this.sync(creatorId, { prune: true });
  }

  /** Seals every key the vault lacks; with `prune`, also drops vault copies of keys we no longer hold. */
  async sync(creatorId: string, options: { prune?: boolean } = {}): Promise<KeyVaultSyncResult> {
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
    if (!creator.keyVaultPublicKey) throw new KeyVaultNotSetUpError();
    const publicKey = Buffer.from(creator.keyVaultPublicKey, "base64");
    const keys = await this.prisma.contentKey.findMany({
      where: { creatorId },
      include: { requiredTier: true },
      orderBy: { createdAt: "asc" },
    });
    const result: KeyVaultSyncResult = { written: 0, deleted: 0, total: keys.length, failed: 0 };

    for (const key of keys) {
      if (key.vaultRecipient === creator.keyVaultPublicKey) continue;
      try {
        const raw = this.deps.unwrapKey(key.wrappedKey);
        const exported: ExportedContentKey = {
          subjectUri: key.subjectUri,
          subjectType: key.subjectType,
          postId: key.postId,
          algorithm: key.algorithm,
          key: raw.toString("base64"),
          audience: key.audience,
          requiredTier: key.requiredTier ? { id: key.requiredTier.id, atRkey: key.requiredTier.atRkey, name: key.requiredTier.name } : null,
          accessPolicyUri: key.accessPolicyUri,
          createdAt: key.createdAt.toISOString(),
        };
        raw.fill(0);
        const sealed = await createKeyExport({ creatorDid: creator.did, keys: [exported], createdAt: this.now() }, [
          recoveryKeyRecipient(publicKey),
        ]);
        await this.deps.store.putContentKey(creator.did, vaultRkey(key.subjectUri), {
          subjectUri: key.subjectUri,
          subjectType: key.subjectType,
          sealed,
          createdAt: key.createdAt.toISOString(),
        });
        // Only mark it if the key wasn't rotated or removed meanwhile.
        await this.prisma.contentKey.updateMany({
          where: { id: key.id, wrappedKey: key.wrappedKey },
          data: { vaultRecipient: creator.keyVaultPublicKey },
        });
        result.written++;
      } catch (error) {
        result.failed++;
        this.log("warn", "key vault write failed; will retry", { creatorId, error: error instanceof Error ? error.message : String(error) });
      }
    }

    if (options.prune) {
      const wanted = new Set(keys.map((k) => vaultRkey(k.subjectUri)));
      for (const record of await this.deps.store.listContentKeys(creator.did)) {
        if (wanted.has(record.rkey)) continue;
        await this.deps.store.deleteContentKey(creator.did, record.rkey);
        result.deleted++;
      }
    }
    if (result.written || result.deleted || result.failed) this.log("info", "key vault synced", { creatorId, ...result });
    return result;
  }

  /**
   * Opens the vault with the creator's passphrase and recreates every content
   * key our database lacks. Never overwrites a key we hold.
   */
  async restore(creatorId: string, passphrase: string): Promise<KeyVaultRestoreResult> {
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: creatorId } });
    const record = await this.deps.store.getRecoveryKey(creator.did);
    if (!record) throw new KeyVaultNotSetUpError();
    const pair = await openRecoveryKey(record.sealedKey, passphrase);
    const publicKey = pair.publicKey.toString("base64");
    const identity = recoveryKeyIdentity(pair);
    const result: KeyVaultRestoreResult = { inVault: 0, restored: 0, present: 0, unreadable: 0, tierMissing: 0 };
    try {
      for (const entry of await this.deps.store.listContentKeys(creator.did)) {
        result.inVault++;
        let keys: ExportedContentKey[];
        try {
          const opened = await openKeyExport(entry.value.sealed, [identity]);
          if (opened.creatorDid !== creator.did) throw new KeyExportError("vault entry belongs to another account");
          keys = opened.keys;
        } catch {
          result.unreadable++;
          continue;
        }
        for (const k of keys) {
          if (await this.prisma.contentKey.findUnique({ where: { subjectUri: k.subjectUri }, select: { id: true } })) {
            result.present++;
            continue;
          }
          const tier =
            k.audience === "TIER" && k.requiredTier?.atRkey
              ? await this.prisma.subscriptionTier.findFirst({ where: { creatorId, atRkey: k.requiredTier.atRkey }, select: { id: true } })
              : null;
          if (k.audience === "TIER" && !tier) {
            // Restoring it without its tier would make it a subscribers-wide key.
            result.tierMissing++;
            continue;
          }
          const raw = Buffer.from(k.key, "base64");
          await this.prisma.contentKey.create({
            data: {
              creatorId,
              subjectUri: k.subjectUri,
              subjectType: k.subjectType,
              algorithm: k.algorithm,
              wrappedKey: this.deps.wrapKey(raw),
              audience: k.audience === "TIER" ? "TIER" : "SUBSCRIBERS",
              requiredTierId: tier?.id ?? null,
              accessPolicyUri: k.accessPolicyUri,
              vaultRecipient: publicKey,
            },
          });
          raw.fill(0);
          result.restored++;
        }
      }
      if (!creator.keyVaultPublicKey) {
        await this.prisma.creator.update({ where: { id: creatorId }, data: { keyVaultPublicKey: publicKey, keyVaultSetUpAt: this.now() } });
      }
    } finally {
      pair.privateKey.fill(0);
    }
    this.log("info", "key vault restore finished", { creatorId, ...result });
    return result;
  }
}
