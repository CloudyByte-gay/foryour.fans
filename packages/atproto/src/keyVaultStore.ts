import { XrpcResponseError, type AccountAgent } from "@atproto/lex";
import { personalspace, SpaceClient } from "@atproto/lex-space";
import { atLexicons, NSID } from "@foryour-fans/lexicons";
import { keyVaultUri } from "./spaces.js";

/**
 * The creator's key vault (docs/creator-key-recovery.md): a personal space
 * `fans.foryour.keyVault/self` in the creator's own account, written through
 * their OAuth session. Holds sealed material only: the recovery key sealed
 * under the creator's passphrase, and one content key per record sealed to
 * that recovery key. Kept apart from `AudienceSpaceStore` so test stores
 * don't have to grow these.
 */
export interface VaultRecord {
  rkey: string;
  value: Record<string, unknown>;
}

export interface KeyVaultStore {
  /** Creates the vault if it doesn't exist. Idempotent. */
  ensureVault(creatorDid: string): Promise<{ spaceUri: string }>;
  getRecoveryKey(creatorDid: string): Promise<Record<string, unknown> | null>;
  putRecoveryKey(creatorDid: string, record: Record<string, unknown>): Promise<void>;
  putContentKey(creatorDid: string, rkey: string, record: Record<string, unknown>): Promise<void>;
  deleteContentKey(creatorDid: string, rkey: string): Promise<void>;
  listContentKeys(creatorDid: string): Promise<VaultRecord[]>;
}

export class KeyVaultError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "KeyVaultError";
  }
}

const vaultSpace = atLexicons.fans.foryour.keyVault;

export function createLexKeyVaultStore(getAgent: (did: string) => Promise<AccountAgent>): KeyVaultStore {
  const open = async (did: string) =>
    SpaceClient.openSpace(vaultSpace, keyVaultUri(did) as Parameters<typeof SpaceClient.openSpace>[1], { agent: await getAgent(did) });
  const wrap = async <T>(what: string, fn: () => Promise<T>): Promise<T> => {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof KeyVaultError) throw error;
      throw new KeyVaultError(`Key vault: failed to ${what}.`, error);
    }
  };

  return {
    ensureVault: (did) =>
      wrap("create the vault", async () => {
        try {
          await SpaceClient.createSpace(await getAgent(did), vaultSpace, { skey: "self", policy: personalspace.policy.$build({}) });
        } catch (error) {
          if (!(error instanceof XrpcResponseError && error.error === "SpaceAlreadyExists")) throw error;
        }
        return { spaceUri: keyVaultUri(did) };
      }),

    getRecoveryKey: (did) =>
      wrap("read the recovery key", async () => {
        try {
          const res = await (await open(did)).getRecord(NSID.vaultRecoveryKey as `${string}.${string}.${string}`, "self");
          return (res.body as { value: Record<string, unknown> }).value;
        } catch (error) {
          if (error instanceof XrpcResponseError && (error.error === "RecordNotFound" || error.error === "SpaceNotFound")) return null;
          throw error;
        }
      }),

    putRecoveryKey: (did, record) =>
      wrap("write the recovery key", async () => {
        await (await open(did)).putRecord({ ...record, $type: NSID.vaultRecoveryKey } as Parameters<SpaceClient["putRecord"]>[0], "self");
      }),

    putContentKey: (did, rkey, record) =>
      wrap("write a content key", async () => {
        await (await open(did)).putRecord({ ...record, $type: NSID.vaultContentKey } as Parameters<SpaceClient["putRecord"]>[0], rkey);
      }),

    deleteContentKey: (did, rkey) =>
      wrap("delete a content key", async () => {
        await (await open(did)).deleteRecord(NSID.vaultContentKey as `${string}.${string}.${string}`, rkey);
      }),

    listContentKeys: (did) =>
      wrap("list content keys", async () => {
        const out: VaultRecord[] = [];
        const space = await open(did);
        for await (const item of space.records()) {
          // Items carry `collection` and `rkey` (com.atproto.space.listRecords#record).
          const r = item as unknown as { collection: string; rkey: string; value?: Record<string, unknown> };
          if (r.collection !== NSID.vaultContentKey) continue;
          out.push({ rkey: r.rkey, value: r.value ?? {} });
        }
        return out;
      }),
  };
}
