import type { ContentRepository, CreatePostInput, GetCreatorFeedOptions, GetFeedOptions, PostRecord, UpdatePostInput } from "./types.js";

/**
 * Placeholder for the atproto Spaces-backed ContentRepository. Not
 * constructed anywhere: apps/api/src/server.ts selects only
 * PrivateContentRepository or CreatorOwnedContentRepository, and
 * ATPROTO_SPACES_ENABLED does not change that selection.
 *
 * Spaces is in public beta (2026-12-01). Step 02 of
 * prompts/atproto-spaces.md built the access side only: the managing-app
 * `checkAccess` endpoint, audience-space mappings and the shared entitlement
 * policy (docs/spaces-implementation.md). Storing gated bodies and media in
 * permissioned space repos, and syncing them, is step 03. Until then every
 * method throws rather than inventing behaviour.
 */
export class AtprotoSpacesContentRepository implements ContentRepository {
  createPost(_input: CreatePostInput): Promise<PostRecord> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }

  updatePost(_postId: string, _creatorId: string, _patch: UpdatePostInput): Promise<PostRecord> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }

  deletePost(_postId: string, _creatorId: string): Promise<void> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }

  getPost(_postId: string): Promise<PostRecord | null> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }

  getCreatorFeed(_creatorId: string, _options?: GetCreatorFeedOptions): Promise<PostRecord[]> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }

  getFeed(_options?: GetFeedOptions): Promise<PostRecord[]> {
    throw new Error("AtprotoSpacesContentRepository is not implemented until Spaces step 03 (docs/spaces-implementation.md).");
  }
}
