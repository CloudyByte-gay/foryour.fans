import type { PostVisibility } from "@foryour-fans/database";

export type { PostVisibility };

/**
 * The storage-agnostic shape every ContentRepository implementation
 * returns. Deliberately NOT the raw Prisma `Post` row — `media` is resolved
 * separately (empty in Phase 7; PostMedia has no writer yet, see
 * packages/database/prisma/schema.prisma), and `atRkey` is an
 * implementation detail of PrivateContentRepository specifically (a
 * hypothetical AtprotoSpacesContentRepository, Phase 11, wouldn't have one
 * the same way), so it's intentionally omitted from this shared shape.
 */
export interface PostRecord {
  id: string;
  creatorId: string;
  visibility: PostVisibility;
  minimumTierId: string | null;
  text: string;
  /**
   * Attachments (WEB PHASE 8), sorted by `sortOrder`. Carries the asset
   * metadata a renderer needs to lay the item out (image vs video, aspect
   * ratio, video length) — never a storage key or signed URL. Empty for a
   * post with no attachments and for a locked-stub view.
   */
  media: Array<{
    mediaAssetId: string;
    sortOrder: number;
    mimeType: string;
    width: number | null;
    height: number | null;
    durationSeconds: number | null;
  }>;
  createdAt: Date;
  updatedAt: Date;
  /**
   * Dual-published-post linkage (prompts/bluesky-public-posts.md,
   * docs/bluesky-public-posts.md). `foryourAtUri`/`Cid` — the
   * `fans.foryour.post` record (the canonical fan-service record).
   * `bskyAtUri`/`Cid` — the paired `app.bsky.feed.post` (the Bluesky-interop
   * record), present only for a PUBLIC post published while the
   * creator-owned-PDS path is enabled. `canonicalUri` — which record is
   * canonical for display/dedupe. `sourceCollections` — which AT collections
   * back this one authored post (`[]` for a Postgres-only gated post,
   * `["fans.foryour.post"]` for a mirror-only public post,
   * `["fans.foryour.post","app.bsky.feed.post"]` for a dual-published one).
   */
  foryourAtUri: string | null;
  foryourAtCid: string | null;
  bskyAtUri: string | null;
  bskyAtCid: string | null;
  canonicalUri: string | null;
  sourceCollections: string[];
  /**
   * Phase 14 — set only by a creator whose `Creator.verificationStatus` is
   * VERIFIED; the gating check itself lives in
   * apps/api/src/routes/posts.ts, not here — ContentRepository stays
   * storage-only and doesn't know about verification, same discipline as
   * entitlement checking (see GetFeedOptions's doc comment below). Purely
   * Postgres bookkeeping, never part of any AT record.
   */
  containsAdultContent: boolean;
}

export interface CreatePostInput {
  creatorId: string;
  visibility: PostVisibility;
  minimumTierId?: string;
  text: string;
  /** BCP-47 codes, mirrored onto both the app.bsky.feed.post and fans.foryour.post. Public posts only. Max 3. */
  langs?: string[];
  /** Hashtags without a leading `#`, mirrored onto both records. Public posts only. Max 8. */
  tags?: string[];
  /**
   * Attachments (WEB PHASE 8). Each `mediaAssetId` must be a READY
   * `MediaAsset` owned by `creatorId`; `sortOrder` is a display index. The
   * bytes stay in app object storage — only refs are stored on the post.
   */
  media?: Array<{ mediaAssetId: string; sortOrder: number }>;
  /** Phase 14 — see PostRecord.containsAdultContent above. Defaults to false. */
  containsAdultContent?: boolean;
}

export interface UpdatePostInput {
  visibility?: PostVisibility;
  /** Pass `null` explicitly to clear it (e.g. moving off TIER visibility); omit to leave unchanged. */
  minimumTierId?: string | null;
  text?: string;
  langs?: string[];
  tags?: string[];
  /**
   * Attachments (WEB PHASE 8). Omit to leave the post's current attachments
   * unchanged; pass an array (including `[]`) to fully replace them.
   */
  media?: Array<{ mediaAssetId: string; sortOrder: number }>;
  /** Phase 14 — see PostRecord.containsAdultContent above. Omit to leave unchanged. */
  containsAdultContent?: boolean;
}

export interface GetCreatorFeedOptions {
  limit?: number;
  /** A post `id` from a previous page's last result — returns posts strictly after it in the same order. Omit for the first page. */
  cursor?: string;
}

export interface GetFeedOptions {
  /**
   * Creator ids whose SUBSCRIBERS/TIER posts should also be candidates —
   * i.e. creators the caller has *some* active subscription to. Every
   * PUBLIC post platform-wide is always a candidate regardless of this
   * list (see docs/architecture.md's Phase 9 section for why "public" and
   * "followed" collapse to the same thing here: there is no Follow model
   * anywhere in prompts/full.md's 17 phases). Being in this list makes a
   * creator's non-public posts *candidates*, not automatically visible —
   * the caller (apps/api/src/routes/feed.ts) still runs each candidate
   * through `canAccess` to enforce the actual tier a subscription unlocks.
   */
  unlockedCreatorIds?: string[];
  limit?: number;
}

/**
 * Storage abstraction for private/paid content — see prompts/full.md PHASE 7
 * and docs/architecture.md. Entitlement checking is deliberately NOT part of
 * this interface: `canAccess` (packages/subscriptions/src/entitlements.ts)
 * is storage-backend-agnostic and is called directly by the routes that use
 * a ContentRepository (see apps/api/src/routes/posts.ts), the same way it
 * would be called regardless of which implementation is wired in.
 *
 * `getPost`/`getCreatorFeed` never return a soft-deleted post (`deletedAt`
 * set) — a deleted post is simply gone from every repository read.
 */
/**
 * The AES-256-GCM primitives CreatorOwnedContentRepository needs for gated
 * content, injected (not imported) so this package stays free of a Node
 * `crypto` / object-storage dependency — the concrete implementation is
 * wired from `@foryour-fans/media` in apps/api. See
 * prompts/creator-owned-pds.md "Required Privacy Design" and
 * docs/creator-owned-pds.md.
 */
export interface ContentCrypto {
  /** 32 random bytes. Never reuse across records. */
  generateContentKey(): Buffer;
  encryptText(text: string, contentKey: Buffer): { algorithm: string; iv: string; ciphertext: string };
  /** Envelope-wrap for at-rest storage in `ContentKey.wrappedKey`. */
  wrapKey(contentKey: Buffer): string;
  /** Media bytes. Needed only by the Spaces media path; ciphertext is base64 with the GCM tag appended. */
  encryptBytes?(bytes: Uint8Array, contentKey: Buffer): { algorithm: string; iv: string; ciphertext: string };
}

/** Data for the creator portability / sync-status panel. */
export interface PortabilityStatus {
  did: string;
  handle: string | null;
  pdsUrl: string | null;
  collections: string[];
  profileSourceUri: string | null;
  serviceConfigUri: string | null;
  lastSyncedAt: Date | null;
  /** True when nothing creator-authored is still app-authoritative. */
  fullyPortable: boolean;
}

export interface ContentRepository {
  createPost(input: CreatePostInput): Promise<PostRecord>;
  /** Throws PostNotFoundError if `postId` doesn't exist, isn't owned by `creatorId`, or is soft-deleted. */
  updatePost(postId: string, creatorId: string, patch: UpdatePostInput): Promise<PostRecord>;
  /** Throws PostNotFoundError under the same conditions as updatePost. Soft-delete — see docs/architecture.md. */
  deletePost(postId: string, creatorId: string): Promise<void>;
  getPost(postId: string): Promise<PostRecord | null>;
  getCreatorFeed(creatorId: string, options?: GetCreatorFeedOptions): Promise<PostRecord[]>;
  /** Every PUBLIC post platform-wide, plus SUBSCRIBERS/TIER posts from `unlockedCreatorIds` — an unfiltered candidate set; see GetFeedOptions. */
  getFeed(options?: GetFeedOptions): Promise<PostRecord[]>;
}
