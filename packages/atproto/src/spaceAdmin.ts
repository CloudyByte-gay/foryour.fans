import { Client, XrpcResponseError, type AccountAgent } from "@atproto/lex";
import { listSpaces, managedspace, SpaceManager } from "@atproto/lex-space";
import { AUDIENCE_SPACE_TYPE } from "./spaces.js";

/**
 * Spaces step 06c: lifecycle reads and repairs on a creator's audience
 * spaces, through the creator's own OAuth session (the space authority).
 * Kept apart from `AudienceSpaceStore` (record writes) so test stores
 * don't have to grow these.
 */

/** What the authority's PDS says about a space. */
export type AudienceSpaceInspection =
  | { state: "ok"; policy: { type: "managedspace"; managingApp: string; publishPolicy: boolean } | { type: string } }
  /** `SpaceDeleted`: the space was deleted. Upstream: drop any copy of its data. */
  | { state: "deleted" }
  /** `SpaceNotFound`: no such space, or no access; the host doesn't say which. */
  | { state: "not-found" };

export interface OwnedAudienceSpace {
  spaceUri: string;
  /** False when the authority has no repo in the space: nothing was ever written. */
  hasRepo: boolean;
}

export interface AudienceSpaceAdmin {
  /** Throws on anything but the three outcomes above (network, 5xx, auth). */
  inspect(creatorDid: string, spaceUri: string): Promise<AudienceSpaceInspection>;
  /** Every `fans.foryour.audience` space the creator is the authority of. */
  listOwned(creatorDid: string): Promise<OwnedAudienceSpace[]>;
  /** Replaces the policy with managedspace naming `managingApp`, unpublished. */
  restorePolicy(creatorDid: string, spaceUri: string, managingApp: string): Promise<void>;
  /** Deletes the space and the authority's repo in it. */
  deleteSpace(creatorDid: string, spaceUri: string): Promise<void>;
}

const MANAGEDSPACE_POLICY = "com.atproto.managedspace.policy";

export function createLexAudienceSpaceAdmin(getAgent: (did: string) => Promise<AccountAgent>): AudienceSpaceAdmin {
  const manager = async (did: string, spaceUri: string) =>
    new SpaceManager(await getAgent(did), spaceUri as ConstructorParameters<typeof SpaceManager>[1]);

  return {
    async inspect(creatorDid, spaceUri) {
      try {
        const { policy } = await (await manager(creatorDid, spaceUri)).getSpace();
        const type = (policy as { $type?: string }).$type ?? "unknown";
        if (type === MANAGEDSPACE_POLICY) {
          const p = policy as { managingApp: string; publishPolicy?: boolean };
          return { state: "ok", policy: { type: "managedspace", managingApp: p.managingApp, publishPolicy: p.publishPolicy ?? false } };
        }
        return { state: "ok", policy: { type } };
      } catch (error) {
        if (error instanceof XrpcResponseError && error.error === "SpaceDeleted") return { state: "deleted" };
        if (error instanceof XrpcResponseError && error.error === "SpaceNotFound") return { state: "not-found" };
        throw error;
      }
    },

    async listOwned(creatorDid) {
      const client = new Client(await getAgent(creatorDid));
      const owned: OwnedAudienceSpace[] = [];
      let cursor: string | undefined;
      do {
        const page = await listSpaces(client, {
          spaceDid: creatorDid as `did:${string}:${string}`,
          spaceType: AUDIENCE_SPACE_TYPE as `${string}.${string}.${string}`,
          limit: 100,
          ...(cursor ? { cursor } : {}),
        });
        for (const s of page.spaces) owned.push({ spaceUri: s.space, hasRepo: s.repoRev !== undefined });
        cursor = page.cursor;
      } while (cursor);
      return owned;
    },

    async restorePolicy(creatorDid, spaceUri, managingApp) {
      await (await manager(creatorDid, spaceUri)).updateSpace(
        managedspace.policy.$build({ managingApp: managingApp as `did:${string}` }),
      );
    },

    async deleteSpace(creatorDid, spaceUri) {
      await (await manager(creatorDid, spaceUri)).deleteSpace();
    },
  };
}
