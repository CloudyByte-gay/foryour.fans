import { randomUUID } from "node:crypto";
import { audienceSpaceUri, spaceRecordUri, type AudienceSpaceStore } from "@foryour-fans/atproto";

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

  uploadBlob = async (_did: string, bytes: Uint8Array, mimeType: string) => {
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
    if (this.failPut || this.failPutCollection === collection) throw new Error("PDS down");
    if (!this.spaces.has(spaceUri)) throw new Error(`no such space ${spaceUri}`);
    const uri = spaceRecordUri(spaceUri, did, collection, rkey);
    this.records.set(uri, record);
    this.cids.set(uri, `bafy${rkey}`);
    return { uri, cid: `bafy${rkey}` };
  };

  deleteSpaceRecord = async (did: string, spaceUri: string, { collection, rkey }: { collection: string; rkey: string }) => {
    const uri = spaceRecordUri(spaceUri, did, collection, rkey);
    this.records.delete(uri);
    this.cids.delete(uri);
  };
}
