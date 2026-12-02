import { parseCid } from "@atproto/lex";
import { delegationTokenProviderFor, SpaceReader } from "@atproto/lex-space";
import { SpaceRef } from "@atproto/syntax";
import { atLexicons } from "@foryour-fans/lexicons";

/**
 * Spaces step 03c: reads one repo of an audience space for the private sync
 * worker (`AudienceSpaceSyncer`, packages/content), verified against the
 * repo's commit. Injected so the syncer stays free of SDK types and runs
 * against an in-memory fake in tests.
 */
export interface SpaceRepoPuller {
  pull(params: {
    spaceUri: string;
    /** The space authority (the creator), whose session mints the delegation token. */
    authorityDid: string;
    /** The repo to pull. Today always the authority's own. */
    repoDid: string;
    /** Our copy's head, if any. Absent → a full snapshot. */
    head?: SpaceRepoHead;
    /** The CID (string) of a record in our copy, or null. Required with `head`. */
    lookup: (collection: string, rkey: string) => Promise<string | null>;
    signal?: AbortSignal;
  }): Promise<SpaceRepoPull>;
}

export interface SpaceRepoHead {
  rev: string;
  /** LtHash state of the repo's records, as of `rev`. */
  state: Uint8Array;
}

export interface PulledSpaceRecord {
  collection: string;
  rkey: string;
  cid: string;
  value: Record<string, unknown>;
}

export interface PulledSpaceChange {
  collection: string;
  rkey: string;
  /** After the sync; null = deleted. */
  cid: string | null;
  /** Before the sync; null = created. */
  prev: string | null;
  value?: Record<string, unknown>;
}

/**
 * How the repo was brought up to date (mirrors `SpaceReader.RepoPull`):
 * - `changes`: incremental, from our head, every op verified against it;
 * - `snapshot`: the repo in full (first pull, or the incremental one failed);
 * - `empty`: the host has no such repo. Our copy is to be dropped.
 */
export type SpaceRepoPull =
  | { type: "changes"; head: SpaceRepoHead; changes: PulledSpaceChange[] }
  | { type: "snapshot"; head: SpaceRepoHead; records: PulledSpaceRecord[] }
  | { type: "empty" };

const audienceSpace = atLexicons.fans.foryour.audience;

export interface LexSpaceRepoPullerOptions {
  /**
   * The authority's session (`oauthClient.restore(did)`). The creator is the
   * space authority, so the PDS admits it without calling our `checkAccess`.
   * The session needs the creator `space:` scope's `read` grant.
   */
  getAgent: (did: string) => Promise<Parameters<typeof delegationTokenProviderFor>[0]>;
  /**
   * Used for every request. The hosts come from DID documents, so a server
   * should pass one that refuses private and loopback addresses
   * (`safeFetchWrap()` from `@atproto-labs/fetch-node`). Defaults to
   * `globalThis.fetch`.
   */
  fetch?: typeof globalThis.fetch;
  didResolver?: SpaceReader.Options["didResolver"];
}

/**
 * Reads a blob referenced by a record in a space repo (step 04 migration
 * verification reads back exactly what it uploaded).
 */
export interface SpaceBlobReader {
  getBlob(params: { spaceUri: string; authorityDid: string; repoDid: string; cid: string; signal?: AbortSignal }): Promise<Uint8Array>;
}

async function openAudienceSpace(options: LexSpaceRepoPullerOptions, spaceUri: string, authorityDid: string) {
  return SpaceReader.openSpace(audienceSpace, SpaceRef.parse(spaceUri), {
    delegationTokenProvider: delegationTokenProviderFor(await options.getAgent(authorityDid)),
    ...(options.fetch ? { fetch: options.fetch } : {}),
    ...(options.didResolver ? { didResolver: options.didResolver } : {}),
  });
}

/** The real blob reader, over `SpaceReader.getBlob`, which checks the bytes against the CID. */
export function createLexSpaceBlobReader(options: LexSpaceRepoPullerOptions): SpaceBlobReader {
  return {
    async getBlob({ spaceUri, authorityDid, repoDid, cid, signal }) {
      const reader = await openAudienceSpace(options, spaceUri, authorityDid);
      const response = await reader.getBlob({ repo: repoDid as `did:${string}:${string}`, cid, signal });
      return new Uint8Array(response.body as Uint8Array);
    },
  };
}

/** The real puller, over `SpaceReader.pullRepo` (@atproto/lex-space 0.1.0). */
export function createLexSpaceRepoPuller(options: LexSpaceRepoPullerOptions): SpaceRepoPuller {
  return {
    async pull({ spaceUri, authorityDid, repoDid, head, lookup, signal }) {
      const reader = await openAudienceSpace(options, spaceUri, authorityDid);
      const cidLookup = async (collection: string, rkey: string) => {
        const cid = await lookup(collection, rkey);
        return cid ? parseCid(cid) : null;
      };
      const pulled = await reader.pullRepo({
        repo: repoDid as `did:${string}:${string}`,
        signal,
        ...(head ? { head, lookup: cidLookup } : { lookup: cidLookup }),
      });
      switch (pulled.type) {
        case "empty":
          return { type: "empty" };
        case "snapshot":
          return {
            type: "snapshot",
            head: pulled.head,
            records: pulled.records.map((r) => ({
              collection: r.collection,
              rkey: r.rkey,
              cid: r.cid.toString(),
              value: r.record as Record<string, unknown>,
            })),
          };
        case "changes":
          return {
            type: "changes",
            head: pulled.head,
            changes: pulled.changes.map((c) => ({
              collection: c.collection,
              rkey: c.rkey,
              cid: c.cid ? c.cid.toString() : null,
              prev: c.prev ? c.prev.toString() : null,
              ...(c.record ? { value: c.record as Record<string, unknown> } : {}),
            })),
          };
      }
    },
  };
}
