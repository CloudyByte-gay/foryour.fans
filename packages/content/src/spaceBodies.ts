import type { Prisma, PrismaClient } from "@foryour-fans/database";
import type { PostRecord } from "./types.js";

/** `Post.spaceBodyCache`: a space record's encrypted body and its CID. */
export interface SpaceBodyCache {
  algorithm: string;
  iv: string;
  ciphertext: string;
  cid: string;
}

export function spaceBodyCacheOf(
  encryptedBody: { algorithm?: unknown; iv?: unknown; ciphertext?: unknown } | null | undefined,
  cid: string,
): SpaceBodyCache | null {
  if (
    !encryptedBody ||
    typeof encryptedBody.algorithm !== "string" ||
    typeof encryptedBody.iv !== "string" ||
    typeof encryptedBody.ciphertext !== "string"
  ) {
    return null;
  }
  return { algorithm: encryptedBody.algorithm, iv: encryptedBody.iv, ciphertext: encryptedBody.ciphertext, cid };
}

export function toSpaceBodyCacheJson(cache: SpaceBodyCache | null): Prisma.InputJsonValue | undefined {
  return cache ? (cache as unknown as Prisma.InputJsonValue) : undefined;
}

export interface SpacePostBodiesDeps {
  unwrapKey(wrapped: string): Buffer;
  decryptText(payload: { algorithm: string; iv: string; ciphertext: string }, key: Buffer): string;
  log?: (message: string, context: Record<string, unknown>) => void;
}

/** A post as an entitled viewer gets it: the body filled in, or marked unavailable. */
export type RevealedPost<T extends PostRecord> = T & { bodyUnavailable?: true };

/**
 * Spaces step 05: fills in the body of space posts for a viewer the caller
 * has ALREADY checked (checkPostAccess). A space post keeps no plaintext in
 * Postgres (`text` is ""); its body is the space record's ciphertext,
 * cached in `Post.spaceBodyCache`, decrypted here with the post's
 * ContentKey. This is the same server key custody the key grant already
 * relies on: foryour.fans can decrypt what it wraps keys for.
 *
 * Never call this for a viewer who failed the entitlement check: it does
 * not check access itself.
 *
 * A space post with no cache or no key (e.g. written by another client, or
 * a sync gap) comes back with `bodyUnavailable: true` and an empty body,
 * never a fallback to anything public. Posts that aren't in a space pass
 * through unchanged.
 */
export class SpacePostBodies {
  constructor(
    private readonly prisma: PrismaClient,
    private readonly deps: SpacePostBodiesDeps,
  ) {}

  async reveal<T extends PostRecord>(posts: readonly T[]): Promise<Array<RevealedPost<T>>> {
    const candidates = posts.filter((p) => p.text === "" && p.visibility !== "PUBLIC");
    if (candidates.length === 0) return [...posts];
    const rows = await this.prisma.post.findMany({
      where: { id: { in: candidates.map((p) => p.id) }, isAuthoritative: false, accessPolicyUri: { startsWith: "at:space/" } },
      select: { id: true, sourceCid: true, spaceBodyCache: true, contentKey: { select: { wrappedKey: true } } },
    });
    const byId = new Map(rows.map((r) => [r.id, r]));
    return posts.map((post) => {
      const row = byId.get(post.id);
      if (!row) return post; // not a space post
      const cache = row.spaceBodyCache as SpaceBodyCache | null;
      if (!cache || !row.contentKey || (row.sourceCid && cache.cid !== row.sourceCid)) {
        return { ...post, bodyUnavailable: true as const };
      }
      try {
        const text = this.deps.decryptText(cache, this.deps.unwrapKey(row.contentKey.wrappedKey));
        return { ...post, text };
      } catch (error) {
        this.deps.log?.("space post body failed to decrypt", {
          postId: post.id,
          error: error instanceof Error ? error.message : String(error),
        });
        return { ...post, bodyUnavailable: true as const };
      }
    });
  }
}
