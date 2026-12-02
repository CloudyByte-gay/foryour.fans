import { createHash, randomUUID } from "node:crypto";
import {
  audienceSpaceUri,
  spaceRecordUri,
  type AudienceSpaceAdmin,
  type AudienceSpaceInspection,
  type AudienceSpaceStore,
  type KeyVaultStore,
  type VaultRecord,
  type SpaceBlobReader,
  type SpaceRepoHead,
  type SpaceRepoPull,
  type SpaceRepoPuller,
} from "@foryour-fans/atproto";

/**
 * In-memory AudienceSpaceStore for tests (not exported from the package):
 * spaces keyed by URI, records and their CIDs by record URI.
 */
export class FakeSpaceStore implements AudienceSpaceStore {
  readonly spaces = new Map<string, { did: string; managingApp: string }>();
  readonly records = new Map<string, Record<string, unknown>>();
  /** Record CID by record URI; tests may change one to simulate an outside write. */
  readonly cids = new Map<string, string>();
  readonly blobs = new Map<string, Uint8Array>();
  createCalls = 0;
  uploadCalls = 0;
  failPut = false;
  /** Fail puts to just this collection. */
  failPutCollection: string | null = null;
  /** Thrown by every write while set (e.g. a rate-limit error). */
  failWith: Error | null = null;
  /** Runs before each put is stored (to race a write against the source). */
  beforePut: ((collection: string, rkey: string) => Promise<void>) | null = null;
  putCalls = 0;
  deleteCalls = 0;

  uploadBlob = async (_did: string, bytes: Uint8Array, mimeType: string) => {
    if (this.failWith) throw this.failWith;
    this.uploadCalls++;
    const cid = `bafkblob${this.uploadCalls}${randomUUID().slice(0, 6)}`;
    this.blobs.set(cid, bytes);
    return { blob: { $type: "blob", ref: { $link: cid }, mimeType, size: bytes.length }, cid };
  };

  createAudienceSpace = async (did: string, { managingApp, skey }: { managingApp: string; skey: string }) => {
    this.createCalls++;
    const spaceUri = audienceSpaceUri(did, skey);
    this.spaces.set(spaceUri, { did, managingApp });
    return { spaceUri };
  };

  putSpaceRecord = async (
    did: string,
    spaceUri: string,
    { collection, rkey, record }: { collection: string; rkey: string; record: Record<string, unknown> },
  ) => {
    if (this.failWith) throw this.failWith;
    if (this.failPut || this.failPutCollection === collection) throw new Error("PDS down");
    await this.beforePut?.(collection, rkey);
    this.putCalls++;
    if (!this.spaces.has(spaceUri)) throw new Error(`no such space ${spaceUri}`);
    const uri = spaceRecordUri(spaceUri, did, collection, rkey);
    this.records.set(uri, record);
    // Content-addressed, like a real CID: a rewrite with new content changes it.
    const cid = `bafy${createHash("sha256").update(JSON.stringify(record)).digest("hex").slice(0, 24)}`;
    this.cids.set(uri, cid);
    return { uri, cid };
  };

  deleteSpaceRecord = async (did: string, spaceUri: string, { collection, rkey }: { collection: string; rkey: string }) => {
    if (this.failWith) throw this.failWith;
    this.deleteCalls++;
    const uri = spaceRecordUri(spaceUri, did, collection, rkey);
    this.records.delete(uri);
    this.cids.delete(uri);
  };
}

/**
 * In-memory AudienceSpaceAdmin over a FakeSpaceStore. Tests steer it with
 * `deleted`, `notFound`, `policies` and `failWith`.
 */
export class FakeSpaceAdmin implements AudienceSpaceAdmin {
  readonly deleted = new Set<string>();
  readonly notFound = new Set<string>();
  /** Overrides the policy a space reports (default: managedspace naming its managingApp). */
  readonly policies = new Map<string, { type: string; managingApp?: string; publishPolicy?: boolean }>();
  /** Spaces on the PDS with no repo in them (never written). */
  readonly empty = new Set<string>();
  failWith: Error | null = null;
  restoreCalls = 0;
  deleteCalls = 0;

  constructor(private readonly store: FakeSpaceStore) {}

  inspect = async (_did: string, spaceUri: string): Promise<AudienceSpaceInspection> => {
    if (this.failWith) throw this.failWith;
    if (this.deleted.has(spaceUri)) return { state: "deleted" };
    if (this.notFound.has(spaceUri) || !this.store.spaces.has(spaceUri)) return { state: "not-found" };
    const override = this.policies.get(spaceUri);
    if (override && override.type !== "managedspace") return { state: "ok", policy: { type: override.type } };
    return {
      state: "ok",
      policy: {
        type: "managedspace",
        managingApp: override?.managingApp ?? this.store.spaces.get(spaceUri)!.managingApp,
        publishPolicy: override?.publishPolicy ?? false,
      },
    };
  };

  listOwned = async (did: string) =>
    [...this.store.spaces.entries()]
      .filter(([uri, s]) => s.did === did && !this.deleted.has(uri))
      .map(([spaceUri]) => ({ spaceUri, hasRepo: !this.empty.has(spaceUri) && [...this.store.records.keys()].some((r) => r.startsWith(`${spaceUri}/`)) }));

  restorePolicy = async (_did: string, spaceUri: string, managingApp: string) => {
    this.restoreCalls++;
    this.policies.delete(spaceUri);
    this.store.spaces.get(spaceUri)!.managingApp = managingApp;
  };

  deleteSpace = async (_did: string, spaceUri: string) => {
    this.deleteCalls++;
    this.store.spaces.delete(spaceUri);
    this.deleted.add(spaceUri);
  };
}

/**
 * Serves the FakeSpaceStore's records the way `SpaceReader.pullRepo` would:
 * a snapshot without a head, otherwise the changes between the store and
 * the syncer's copy, which it reads through `lookup` (as the real one does
 * to verify each op).
 */
export class FakePuller implements SpaceRepoPuller {
  readonly heads: Array<SpaceRepoHead | undefined> = [];
  fail: Error | null = null;
  empty = false;
  onPull: (() => Promise<void>) | null = null;
  private rev = 0;
  private readonly seen = new Map<string, Set<string>>();

  constructor(private readonly store: FakeSpaceStore) {}

  pull: SpaceRepoPuller["pull"] = async ({ spaceUri, repoDid, head, lookup }) => {
    this.heads.push(head);
    await this.onPull?.();
    if (this.fail) throw this.fail;
    if (this.empty) return { type: "empty" };

    const prefix = `${spaceUri}/${repoDid}/`;
    const current = new Map<string, { collection: string; rkey: string; cid: string; value: Record<string, unknown> }>();
    for (const [uri, value] of this.store.records) {
      if (!uri.startsWith(prefix)) continue;
      const [collection, rkey] = uri.slice(prefix.length).split("/") as [string, string];
      current.set(`${collection}/${rkey}`, { collection, rkey, cid: this.store.cids.get(uri)!, value });
    }
    const seen = this.seen.get(spaceUri) ?? new Set<string>();
    const keys = new Set([...seen, ...current.keys()]);
    this.seen.set(spaceUri, keys);
    this.rev++;
    const nextHead = { rev: `rev${this.rev}`, state: new Uint8Array([this.rev]) };
    if (!head) {
      return { type: "snapshot", head: nextHead, records: [...current.values()] } satisfies SpaceRepoPull;
    }
    const changes = [];
    for (const key of keys) {
      const [collection, rkey] = key.split("/") as [string, string];
      const prev = await lookup(collection, rkey);
      const cur = current.get(key);
      if ((cur?.cid ?? null) !== prev) {
        changes.push({ collection, rkey, cid: cur?.cid ?? null, prev, ...(cur ? { value: cur.value } : {}) });
      }
    }
    return { type: "changes", head: nextHead, changes };
  };
}


/** Serves FakeSpaceStore blobs by CID; tests may swap bytes to simulate corruption. */
export class FakeBlobReader implements SpaceBlobReader {
  constructor(private readonly store: FakeSpaceStore) {}

  getBlob: SpaceBlobReader["getBlob"] = async ({ cid }) => {
    const bytes = this.store.blobs.get(cid);
    if (!bytes) throw new Error(`BlobNotFound ${cid}`);
    return bytes;
  };
}

/** In-memory KeyVaultStore: one vault per DID. `failWith` makes every write throw. */
export class FakeKeyVaultStore implements KeyVaultStore {
  readonly vaults = new Map<string, { recoveryKey: Record<string, unknown> | null; keys: Map<string, Record<string, unknown>> }>();
  failWith: Error | null = null;
  putCalls = 0;

  private vault(did: string) {
    const v = this.vaults.get(did);
    if (!v) throw new Error(`SpaceNotFound: no vault for ${did}`);
    return v;
  }

  ensureVault = async (did: string) => {
    if (!this.vaults.has(did)) this.vaults.set(did, { recoveryKey: null, keys: new Map() });
    return { spaceUri: `at:space/${did}/fans.foryour.keyVault/self` };
  };

  getRecoveryKey = async (did: string) => this.vaults.get(did)?.recoveryKey ?? null;

  putRecoveryKey = async (did: string, record: Record<string, unknown>) => {
    if (this.failWith) throw this.failWith;
    this.vault(did).recoveryKey = JSON.parse(JSON.stringify(record)) as Record<string, unknown>;
  };

  putContentKey = async (did: string, rkey: string, record: Record<string, unknown>) => {
    if (this.failWith) throw this.failWith;
    this.putCalls++;
    // Round-trip through JSON, as a PDS stores it.
    this.vault(did).keys.set(rkey, JSON.parse(JSON.stringify(record)) as Record<string, unknown>);
  };

  deleteContentKey = async (did: string, rkey: string) => {
    if (this.failWith) throw this.failWith;
    this.vault(did).keys.delete(rkey);
  };

  listContentKeys = async (did: string): Promise<VaultRecord[]> =>
    [...(this.vaults.get(did)?.keys.entries() ?? [])].map(([rkey, value]) => ({ rkey, value }));
}
