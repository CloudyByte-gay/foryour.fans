import type { AudienceSpace, Creator, Post, Prisma, PrismaClient } from "@foryour-fans/database";
import { NSID } from "@foryour-fans/lexicons";
import {
  AtRecordDeleteError,
  AtRecordPublishError,
  nextTid,
  spaceRecordUri,
  type AudienceSpaceStore,
} from "@foryour-fans/atproto";
import {
  CreatorOwnedContentRepository,
  type CreatorOwnedContentRepositoryDeps,
  type GatedPublishResult,
} from "./creatorOwnedRepository.js";
import { ensureAudienceSpace } from "./audienceSpaces.js";
import { spaceBodyCacheOf, toSpaceBodyCacheJson } from "./spaceBodies.js";
import { PostMediaError } from "./media.js";
import type { CreatePostInput, PostRecord, UpdatePostInput } from "./types.js";

export interface AtprotoSpacesContentRepositoryDeps extends CreatorOwnedContentRepositoryDeps {
  spaceStore: AudienceSpaceStore;
  /** `did#serviceId` written into each new space's managedspace policy (ATPROTO_SPACES_MANAGING_APP). */
  managingApp: string;
  /**
   * Whether this creator's gated posts go to a space: the opt-in cohort on a
   * probed PDS host, and not held back by a migration in progress or rolled
   * back (see `spacesRoutingFor`). False → the creator's gated posts stay
   * private in Postgres. They never take the public-repo gated path.
   */
  isSpacesCreator: (creator: { id: string; did: string; pdsUrl: string | null }) => boolean | Promise<boolean>;
  /** Reads an asset's plaintext bytes from app object storage (S3ObjectStorage.getObjectBytes). */
  readMediaBytes: (storageKey: string) => Promise<Uint8Array>;
  /**
   * Called after a gated post's keys change (publish or edit), e.g. to copy
   * the new keys into the creator's key vault (CreatorKeyVault.sync). Its
   * failure never fails the write; the sync worker catches up.
   */
  onContentKeysChanged?: (creatorId: string) => Promise<unknown>;
}

/**
 * `fans.foryour.media.blob` has `maxSize: 5000000`, and AES-256-GCM adds a
 * 16-byte tag. Larger assets can't go into a space until the Lexicon changes
 * (or media is chunked), so they are refused rather than silently left out.
 */
export const MAX_SPACE_MEDIA_PLAINTEXT_BYTES = 5_000_000 - 16;

interface SpaceMediaWrite {
  mediaAssetId: string;
  uri: string;
  cid: string;
  /** Set only for a record this publish created (vs. reused). */
  created?: { blobCid: string; algorithm: string; wrappedKey: string; rkey: string };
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
 * Media attached to a gated post goes into the same space: each asset's
 * bytes are encrypted with their own key, uploaded as a blob, and described
 * by a `fans.foryour.media` record whose `encryption.keyRef` is its own space
 * URI (a `ContentKey` with subjectType "media"). The post record lists them
 * in `media`. An asset already in the same space (attached to another live
 * post) is reused; one already in a different space is refused. App object
 * storage still holds the plaintext and still serves fans today.
 *
 * `AudienceSpaceSyncer` (spaceSync.ts) reconciles these rows with the space
 * afterwards; `rebuildFromPds` still reads the public repo only (run the
 * worker with `--full` to rebuild space posts). Not built yet: the creator
 * re-consent that grants the `space:` scope this needs. Disabled unless
 * ATPROTO_SPACES_ENABLED, which production refuses.
 */
export class AtprotoSpacesContentRepository extends CreatorOwnedContentRepository {
  private readonly spaceStore: AudienceSpaceStore;
  private readonly managingApp: string;
  private readonly isSpacesCreator: AtprotoSpacesContentRepositoryDeps["isSpacesCreator"];
  private readonly readMediaBytes: AtprotoSpacesContentRepositoryDeps["readMediaBytes"];
  private readonly onContentKeysChanged: AtprotoSpacesContentRepositoryDeps["onContentKeysChanged"];

  constructor(prisma: PrismaClient, deps: AtprotoSpacesContentRepositoryDeps) {
    // `config.gatedContentEnabled` is the public-repo PoC switch. This class
    // never takes that path (publishGatedPost is overridden and
    // gatedPostsStayPrivate ignores the flag), so it needs only the crypto.
    if (!deps.crypto) {
      throw new Error("AtprotoSpacesContentRepository requires a ContentCrypto implementation");
    }
    super(prisma, deps);
    this.spaceStore = deps.spaceStore;
    this.managingApp = deps.managingApp;
    this.isSpacesCreator = deps.isSpacesCreator;
    this.readMediaBytes = deps.readMediaBytes;
    this.onContentKeysChanged = deps.onContentKeysChanged;
    if (!deps.crypto.encryptBytes) {
      throw new Error("AtprotoSpacesContentRepository requires ContentCrypto.encryptBytes for media");
    }
  }

  override async createPost(input: CreatePostInput): Promise<PostRecord> {
    const post = await super.createPost(input);
    if (post.visibility !== "PUBLIC") await this.keysChanged(input.creatorId);
    return post;
  }

  override async updatePost(postId: string, creatorId: string, patch: UpdatePostInput): Promise<PostRecord> {
    const post = await super.updatePost(postId, creatorId, patch);
    if (post.visibility !== "PUBLIC") await this.keysChanged(creatorId);
    return post;
  }

  private async keysChanged(creatorId: string): Promise<void> {
    if (!this.onContentKeysChanged) return;
    try {
      await this.onContentKeysChanged(creatorId);
    } catch (error) {
      console.error("[spaces] key vault update failed; the sync worker will retry", error instanceof Error ? error.message : error);
    }
  }

  protected override async publishGatedPost(
    did: string,
    input: CreatePostInput,
    createdAt: Date,
  ): Promise<GatedPublishResult> {
    const creator = await this.prisma.creator.findUniqueOrThrow({ where: { id: input.creatorId } });
    if (!(await this.isSpacesCreator(creator))) {
      // createPost/updatePost route non-space creators to the private path
      // first; reaching here means the routing changed under us.
      throw new AtRecordPublishError("This creator's gated posts are not routed to a space.", undefined);
    }
    const crypto = this.crypto!;
    const space = await ensureAudienceSpace(this.prisma, this.spaceStore, this.managingApp, {
      creatorId: input.creatorId,
      creatorDid: did,
      audience: input.visibility === "TIER" ? "TIER" : "SUBSCRIBERS",
      minimumTierId: input.minimumTierId ?? null,
    });

    const rkey = nextTid();
    const postUri = spaceRecordUri(space.spaceUri, did, NSID.post, rkey);
    const audience = input.visibility === "TIER" ? "TIER" : "SUBSCRIBERS";
    const media = await this.publishSpaceMedia(did, space, input, createdAt);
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
          ...(media.length > 0 ? { media: media.map((m) => ({ uri: m.uri, cid: m.cid })) } : {}),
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
        persist: async (tx: Prisma.TransactionClient, postId: string) => {
          // The private ciphertext cache the API decrypts for entitled viewers (step 05).
          await tx.post.update({
            where: { id: postId },
            data: { spaceBodyCache: toSpaceBodyCacheJson(spaceBodyCacheOf(enc, result.cid)) },
          });
          for (const m of media) {
            if (!m.created) continue;
            await tx.mediaAsset.update({
              where: { id: m.mediaAssetId },
              data: { sourceUri: m.uri, sourceCid: m.cid, pdsBlobCid: m.created.blobCid, encrypted: true },
            });
            await tx.contentKey.create({
              data: {
                creatorId: input.creatorId,
                subjectUri: m.uri,
                subjectType: "media",
                algorithm: m.created.algorithm,
                wrappedKey: m.created.wrappedKey,
                audience,
                requiredTierId: audience === "TIER" ? (input.minimumTierId ?? null) : null,
                accessPolicyUri: space.spaceUri,
              },
            });
          }
        },
      };
    } catch (error) {
      await this.rollbackMedia(did, space.spaceUri, media);
      throw new AtRecordPublishError("Failed to write the gated fans.foryour.post to the creator's audience space.", error);
    }
  }

  /**
   * Encrypts and writes each attachment into the post's space, in display
   * order. On any failure, records this call created are deleted again.
   */
  private async publishSpaceMedia(
    did: string,
    space: AudienceSpace,
    input: CreatePostInput,
    createdAt: Date,
  ): Promise<SpaceMediaWrite[]> {
    const items = [...(input.media ?? [])].sort((a, b) => a.sortOrder - b.sortOrder);
    if (items.length === 0) return [];
    const crypto = this.crypto!;
    const assets = await this.prisma.mediaAsset.findMany({ where: { id: { in: items.map((i) => i.mediaAssetId) } } });
    const byId = new Map(assets.map((a) => [a.id, a]));
    const out: SpaceMediaWrite[] = [];

    try {
      for (const item of items) {
        const asset = byId.get(item.mediaAssetId);
        if (!asset || asset.creatorId !== input.creatorId) {
          throw new PostMediaError("An attached media asset does not exist or does not belong to you.");
        }
        if (asset.sourceUri) {
          const key = await this.prisma.contentKey.findUnique({ where: { subjectUri: asset.sourceUri } });
          if (key?.accessPolicyUri === space.spaceUri && asset.sourceCid) {
            out.push({ mediaAssetId: asset.id, uri: asset.sourceUri, cid: asset.sourceCid });
            continue;
          }
          throw new PostMediaError(
            "An attached media asset is already published for a different audience. Upload it again for this post.",
          );
        }
        if (asset.size > MAX_SPACE_MEDIA_PLAINTEXT_BYTES) {
          throw new PostMediaError("Media over 5 MB can't be attached to a subscriber-only post yet.");
        }

        const bytes = await this.readMediaBytes(asset.storageKey);
        const key = crypto.generateContentKey();
        const enc = crypto.encryptBytes!(bytes, key);
        const uploaded = await this.spaceStore.uploadBlob(
          did,
          Buffer.from(enc.ciphertext, "base64"),
          "application/octet-stream",
        );
        const rkey = nextTid();
        const uri = spaceRecordUri(space.spaceUri, did, NSID.media, rkey);
        const written = await this.spaceStore.putSpaceRecord(did, space.spaceUri, {
          collection: NSID.media,
          rkey,
          record: {
            $type: NSID.media,
            blob: uploaded.blob,
            mimeType: asset.mimeType,
            size: bytes.length,
            ...(asset.width ? { width: asset.width } : {}),
            ...(asset.height ? { height: asset.height } : {}),
            ...(asset.duration !== null ? { duration: asset.duration } : {}),
            encryption: { algorithm: enc.algorithm, keyRef: uri, iv: enc.iv },
            createdAt: createdAt.toISOString(),
          },
        });
        out.push({
          mediaAssetId: asset.id,
          uri,
          cid: written.cid,
          created: { blobCid: uploaded.cid, algorithm: enc.algorithm, wrappedKey: crypto.wrapKey(key), rkey },
        });
      }
      return out;
    } catch (error) {
      await this.rollbackMedia(did, space.spaceUri, out);
      if (error instanceof PostMediaError) throw error;
      throw new AtRecordPublishError("Failed to write media to the creator's audience space.", error);
    }
  }

  private async rollbackMedia(did: string, spaceUri: string, media: SpaceMediaWrite[]): Promise<void> {
    for (const m of media) {
      if (!m.created) continue;
      await this.spaceStore
        .deleteSpaceRecord(did, spaceUri, { collection: NSID.media, rkey: m.created.rkey })
        .catch((error: unknown) => {
          console.error(`[spaces] orphaned media record ${m.uri}; rollback delete failed`, error);
        });
    }
  }

  /**
   * A gated post leaves Postgres only for a space creator, and only into
   * their space. Deliberately not `super`: that answers whether the
   * public-repo PoC is on, which must never matter here.
   */
  protected override async gatedPostsStayPrivate(creator: Creator): Promise<boolean> {
    return !this.crypto || !(await this.isSpacesCreator(creator));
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
    await this.retractSpaceMedia(did, space, post.id);
  }

  /**
   * Removes this post's media records from the space, except any still
   * attached to another live post, and clears their local pointers and keys
   * so a later publish writes them afresh.
   */
  private async retractSpaceMedia(did: string, space: AudienceSpace, postId: string): Promise<void> {
    const links = await this.prisma.postMedia.findMany({ where: { postId }, include: { mediaAsset: true } });
    for (const { mediaAsset: asset } of links) {
      if (!asset.sourceUri) continue;
      const key = await this.prisma.contentKey.findUnique({ where: { subjectUri: asset.sourceUri } });
      if (key?.accessPolicyUri !== space.spaceUri) continue;
      const sharedWith = await this.prisma.postMedia.count({
        where: { mediaAssetId: asset.id, postId: { not: postId }, post: { deletedAt: null } },
      });
      if (sharedWith > 0) continue;
      try {
        await this.spaceStore.deleteSpaceRecord(did, space.spaceUri, { collection: NSID.media, rkey: rkeyOf(asset.sourceUri) });
      } catch (error) {
        throw new AtRecordDeleteError("Failed to retract media from the creator's audience space.", error);
      }
      await this.prisma.$transaction([
        this.prisma.contentKey.delete({ where: { id: key.id } }),
        this.prisma.mediaAsset.update({
          where: { id: asset.id },
          data: { sourceUri: null, sourceCid: null, pdsBlobCid: null, encrypted: false },
        }),
      ]);
    }
  }
}

function rkeyOf(uri: string): string {
  const parts = uri.split("/");
  return parts[parts.length - 1] ?? uri;
}
