import type { AudienceSpace, Post, PrismaClient } from "@foryour-fans/database";
import { NSID } from "@foryour-fans/lexicons";
import {
  AtRecordDeleteError,
  AtRecordPublishError,
  AUDIENCE_SPACE_TYPE,
  nextTid,
  spaceRecordUri,
  type AudienceSpaceStore,
} from "@foryour-fans/atproto";
import {
  CreatorOwnedContentRepository,
  type CreatorOwnedContentRepositoryDeps,
} from "./creatorOwnedRepository.js";
import type { CreatePostInput } from "./types.js";

export interface AtprotoSpacesContentRepositoryDeps extends CreatorOwnedContentRepositoryDeps {
  spaceStore: AudienceSpaceStore;
  /** `did#serviceId` written into each new space's managedspace policy (ATPROTO_SPACES_MANAGING_APP). */
  managingApp: string;
  /**
   * Whether this creator's gated posts go to a space (the opt-in cohort on a
   * probed PDS host). False → the inherited public-repo gated path.
   */
  isSpacesCreator: (creator: { did: string; pdsUrl: string | null }) => boolean;
}

/**
 * Spaces step 03 (docs/spaces-implementation.md): the creator-owned-PDS
 * repository, with gated posts stored in the creator's
 * `fans.foryour.audience` permissioned space instead of their public repo.
 *
 * Public posts behave exactly as in `CreatorOwnedContentRepository`
 * (dual-published, public). For a SUBSCRIBERS/TIER post:
 *
 * - The body is still AES-256-GCM-encrypted, and the content key still only
 *   leaves through the entitlement-checked key grant. The space is a second
 *   gate, not a replacement: the PDS host can read space records, so
 *   plaintext never goes there.
 * - The `fans.foryour.post` record goes into the creator's repo *inside* the
 *   matching audience space (one per audience: subscribers, or per minimum
 *   tier), created on first use with a managedspace policy naming this app.
 *   Our `checkAccess` endpoint then decides who the PDS lets read it.
 * - No `fans.foryour.accessPolicy` record is written to the public repo. A
 *   public policy record would reveal that a gated post exists and when; the
 *   space itself is the access policy. `Post.accessPolicyUri` and
 *   `ContentKey.accessPolicyUri` hold the space URI, so the key-grant
 *   response tells a fan's client which space to open.
 *
 * Not built yet (later steps): media in spaces, the sync worker that indexes
 * space records, rebuilding space posts in `rebuildFromPds` (it reads the
 * public repo only), and the creator re-consent that grants the `space:`
 * scope this needs. Disabled unless ATPROTO_SPACES_ENABLED, which production
 * refuses.
 */
export class AtprotoSpacesContentRepository extends CreatorOwnedContentRepository {
  private readonly spaceStore: AudienceSpaceStore;
  private readonly managingApp: string;
  private readonly isSpacesCreator: AtprotoSpacesContentRepositoryDeps["isSpacesCreator"];

  constructor(prisma: PrismaClient, deps: AtprotoSpacesContentRepositoryDeps) {
    if (!deps.config.gatedContentEnabled || !deps.crypto) {
      throw new Error("AtprotoSpacesContentRepository requires gatedContentEnabled and a ContentCrypto implementation");
    }
    super(prisma, deps);
    this.spaceStore = deps.spaceStore;
    this.managingApp = deps.managingApp;
    this.isSpacesCreator = deps.isSpacesCreator;
  }

  protected override async publishGatedPost(
    did: string,
    input: CreatePostInput,
    createdAt: Date,
  ): Promise<{ postUri: string; postCid: string; policyUri: string; algorithm: string; wrappedKey: string }> {
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: input.creatorId } });
    if (!this.isSpacesCreator(creator)) {
      return super.publishGatedPost(did, input, createdAt);
    }
    const crypto = this.crypto!;
    const space = await this.ensureAudienceSpace(input.creatorId, did, input.visibility, input.minimumTierId);

    const rkey = nextTid();
    const postUri = spaceRecordUri(space.spaceUri, did, NSID.post, rkey);
    const contentKey = crypto.generateContentKey();
    const enc = crypto.encryptText(input.text, contentKey);
    try {
      const result = await this.spaceStore.putSpaceRecord(did, space.spaceUri, {
        collection: NSID.post,
        rkey,
        record: {
          $type: NSID.post,
          text: "",
          visibility: input.visibility === "TIER" ? "tier" : "subscribers",
          createdAt: createdAt.toISOString(),
          sourceApp: this.config.sourceApp,
          encryptedBody: {
            algorithm: enc.algorithm,
            // The record's own URI, as for a creator-owned gated post; it is
            // also ContentKey.subjectUri, which the key grant looks up.
            keyRef: postUri,
            iv: enc.iv,
            ciphertext: enc.ciphertext,
          },
        },
      });
      if (result.uri !== postUri) {
        throw new Error(`PDS reported ${result.uri} for a record written at ${postUri}`);
      }
      return {
        postUri,
        postCid: result.cid,
        policyUri: space.spaceUri,
        algorithm: enc.algorithm,
        wrappedKey: crypto.wrapKey(contentKey),
      };
    } catch (error) {
      throw new AtRecordPublishError("Failed to write the gated fans.foryour.post to the creator's audience space.", error);
    }
  }

  protected override async retractPdsRecords(did: string, post: Post): Promise<void> {
    const space = post.accessPolicyUri
      ? await this.prisma.audienceSpace.findUnique({ where: { spaceUri: post.accessPolicyUri } })
      : null;
    if (!space || !post.sourceUri) {
      // Not a space post (public, or a gated post from before Spaces).
      return super.retractPdsRecords(did, post);
    }
    try {
      await this.spaceStore.deleteSpaceRecord(did, space.spaceUri, { collection: NSID.post, rkey: rkeyOf(post.sourceUri) });
    } catch (error) {
      throw new AtRecordDeleteError("Failed to retract the gated post from the creator's audience space.", error);
    }
  }

  /**
   * The ACTIVE audience space for this audience, creating it on the
   * creator's PDS first if needed. PDS first, then the row: a failure in
   * between leaves at most an empty space on the PDS, which the next call
   * can't see and so replaces — never a row pointing at no space. A
   * concurrent creator for the same audience loses on the partial unique
   * index and reuses the winner's row.
   */
  private async ensureAudienceSpace(
    creatorId: string,
    creatorDid: string,
    visibility: CreatePostInput["visibility"],
    minimumTierId: string | undefined,
  ): Promise<AudienceSpace> {
    const audience = visibility === "TIER" ? "TIER" : "SUBSCRIBERS";
    const tierId = audience === "TIER" ? (minimumTierId ?? null) : null;
    if (audience === "TIER" && !tierId) {
      throw new AtRecordPublishError("A TIER post needs a minimum tier to choose its audience space.", undefined);
    }
    const where = { creatorId, status: "ACTIVE" as const, audience, minimumTierId: tierId } as const;
    const existing = await this.prisma.audienceSpace.findFirst({ where });
    if (existing) {
      return existing;
    }

    const skey = nextTid();
    const { spaceUri } = await this.spaceStore.createAudienceSpace(creatorDid, {
      managingApp: this.managingApp,
      skey,
    });
    try {
      return await this.prisma.audienceSpace.create({
        data: {
          creatorId,
          authorityDid: creatorDid,
          spaceType: AUDIENCE_SPACE_TYPE,
          skey,
          spaceUri,
          audience,
          minimumTierId: tierId,
          managingApp: this.managingApp,
        },
      });
    } catch (error) {
      const winner = await this.prisma.audienceSpace.findFirst({ where });
      if (winner) {
        return winner;
      }
      throw error;
    }
  }
}

function rkeyOf(uri: string): string {
  const parts = uri.split("/");
  return parts[parts.length - 1] ?? uri;
}
