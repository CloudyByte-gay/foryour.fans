import { Client, XrpcResponseError, type AccountAgent } from "@atproto/lex";
import { managedspace, SpaceClient } from "@atproto/lex-space";
import { atLexicons } from "@foryour-fans/lexicons";
import { audienceSpaceUri } from "./spaces.js";

/**
 * Spaces step 03: writes into a creator's `fans.foryour.audience` space,
 * through the creator's own OAuth session. Injected into
 * `AtprotoSpacesContentRepository` (packages/content) the same way
 * `PublishAtRecord` is, so the repository stays free of SDK types and is
 * testable against an in-memory fake.
 *
 * Every write targets the creator's own repo inside the space; nothing here
 * reads another account's repo, so no space credential is ever minted.
 */
export interface AudienceSpaceStore {
  /**
   * Creates a managedspace-governed `fans.foryour.audience` space with the
   * creator as authority and `managingApp` (did#serviceId) deciding access.
   * `skey` is a TID minted by the caller so the local `AudienceSpace` row
   * and the PDS space agree on the URI before either exists. Idempotent: a
   * space that already exists under that key is treated as created.
   */
  createAudienceSpace(creatorDid: string, params: { managingApp: string; skey: string }): Promise<{ spaceUri: string }>;
  putSpaceRecord(
    creatorDid: string,
    spaceUri: string,
    params: { collection: string; rkey: string; record: Record<string, unknown> },
  ): Promise<{ uri: string; cid: string }>;
  deleteSpaceRecord(creatorDid: string, spaceUri: string, params: { collection: string; rkey: string }): Promise<void>;
  /**
   * Uploads bytes to the creator's PDS blob store (`com.atproto.repo.uploadBlob`).
   * Spaces have no upload method of their own: a blob becomes part of a space
   * by being referenced from a space record. PDS 0.6.1 serves a blob on the
   * public `com.atproto.sync.getBlob` only when a *public* record references
   * it (`record_blob`); space references are tracked separately
   * (`space_record_blob`) and served only by `com.atproto.space.getBlob`
   * after the access check. Callers upload ciphertext only regardless.
   *
   * `blob` is the lex BlobRef, opaque to callers: put it in a record as-is.
   */
  uploadBlob(creatorDid: string, bytes: Uint8Array, mimeType: string): Promise<{ blob: unknown; cid: string }>;
}

export class AudienceSpaceWriteError extends Error {
  constructor(
    message: string,
    readonly cause?: unknown,
  ) {
    super(message);
    this.name = "AudienceSpaceWriteError";
  }
}

const audienceSpace = atLexicons.fans.foryour.audience;

/**
 * The real store, over `@atproto/lex-space`. `getAgent` restores the
 * creator's OAuth session (`oauthClient.restore(did)`); an `OAuthSession`
 * satisfies lex's `AccountAgent` structurally (did + fetchHandler).
 *
 * The session must hold the creator `space:` scope (`creatorSpacesScope()`),
 * which today only a re-consent can grant (step 05). Without it the PDS
 * answers 403 and the write throws `AudienceSpaceWriteError`.
 */
export function createLexAudienceSpaceStore(getAgent: (did: string) => Promise<AccountAgent>): AudienceSpaceStore {
  const open = async (did: string, spaceUri: string) =>
    SpaceClient.openSpace(audienceSpace, spaceUri as Parameters<typeof SpaceClient.openSpace>[1], {
      agent: await getAgent(did),
    });

  return {
    async createAudienceSpace(creatorDid, { managingApp, skey }) {
      const spaceUri = audienceSpaceUri(creatorDid, skey);
      try {
        await SpaceClient.createSpace(await getAgent(creatorDid), audienceSpace, {
          skey,
          policy: managedspace.policy.$build({ managingApp: managingApp as `did:${string}` }),
        });
        return { spaceUri };
      } catch (error) {
        if (error instanceof XrpcResponseError && error.error === "SpaceAlreadyExists") {
          return { spaceUri };
        }
        throw new AudienceSpaceWriteError("Failed to create the creator's audience space.", error);
      }
    },

    async putSpaceRecord(creatorDid, spaceUri, { collection, rkey, record }) {
      try {
        const space = await open(creatorDid, spaceUri);
        const res = await space.putRecord(
          { ...record, $type: collection } as Parameters<typeof space.putRecord>[0],
          rkey,
        );
        return { uri: res.body.uri, cid: res.body.cid };
      } catch (error) {
        throw new AudienceSpaceWriteError(`Failed to write ${collection} to the audience space.`, error);
      }
    },

    async uploadBlob(creatorDid, bytes, mimeType) {
      try {
        const res = await new Client(await getAgent(creatorDid)).uploadBlob(bytes, { encoding: mimeType as `${string}/${string}` });
        const blob = res.body.blob;
        // A fresh upload always returns the typed form ({ $type: "blob", ref }),
        // never the legacy { cid } form.
        const cid = "ref" in blob ? blob.ref.toString() : blob.cid;
        return { blob, cid };
      } catch (error) {
        throw new AudienceSpaceWriteError("Failed to upload a blob to the creator's PDS.", error);
      }
    },

    async deleteSpaceRecord(creatorDid, spaceUri, { collection, rkey }) {
      try {
        const space = await open(creatorDid, spaceUri);
        await space.deleteRecord(collection as `${string}.${string}.${string}`, rkey);
      } catch (error) {
        throw new AudienceSpaceWriteError(`Failed to delete ${collection} from the audience space.`, error);
      }
    },
  };
}
