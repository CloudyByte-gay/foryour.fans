import type { PrismaClient } from "@foryour-fans/database";
import { createKeyExport, passphraseRecipient } from "@foryour-fans/media";
import {
  ContentKeyNotFoundError,
  KeyGrantDeniedError,
  type KeyGrantService,
} from "@foryour-fans/subscriptions";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { requireCsrf, requireSession } from "../plugins/session.js";

export interface ContentKeysRoutesOptions {
  prisma: PrismaClient;
  /** Absent unless CREATOR_OWNED_GATED_CONTENT_ENABLED — see app.ts. */
  keyGrantService?: KeyGrantService;
  /** Per-IP limit on key exports (each one runs a ~128 MiB scrypt). Relaxed under test like the other limits. */
  exportRateLimitMax?: number;
}

const NOT_ENABLED_MESSAGE =
  "Gated creator-owned content is not enabled on this deployment. See docs/creator-owned-pds.md for the protocol gap.";

/** Minimum passphrase length for a key export. The export is only as strong as this. */
export const MIN_EXPORT_PASSPHRASE_LENGTH = 12;

const exportBodySchema = z.object({
  passphrase: z
    .string()
    .min(MIN_EXPORT_PASSPHRASE_LENGTH, `Passphrase must be at least ${MIN_EXPORT_PASSPHRASE_LENGTH} characters.`)
    .max(1024),
});

const grantBodySchema = z.object({
  /**
   * URI of the gated fans.foryour.post (or fans.foryour.media) record: an
   * `at://` URI in a public repo, or an `at:space/` URI for a record in an
   * audience space (Spaces steps 03+; found missing by the step 05d matrix).
   */
  subjectUri: z
    .string()
    .min(1)
    .refine((uri) => uri.startsWith("at://") || uri.startsWith("at:space/"), "subjectUri must be an at:// or at:space/ URI"),
});

/**
 * `POST /content-keys/grant` — the browser-facing side of the
 * entitlement→decryption-key boundary (prompts/creator-owned-pds.md
 * "Entitlement and Key Grants"). The viewer's DID comes from their session,
 * never the request body. A key is returned ONLY for a currently-paid,
 * tier-sufficient ACTIVE subscription (or the creator themselves); every
 * other subscription state is denied with a reason. The browser must never
 * receive a key for content the current viewer cannot access.
 *
 * When gated creator-owned content is not enabled for this deployment
 * (`keyGrantService` absent), the route replies 501 — the documented
 * protocol gap, not a bug.
 */
export async function contentKeysRoutes(app: FastifyInstance, opts: ContentKeysRoutesOptions): Promise<void> {
  app.post("/content-keys/grant", { preHandler: [requireSession, requireCsrf] }, async (request, reply) => {
    if (!opts.keyGrantService) {
      return reply.status(501).send({ error: { message: NOT_ENABLED_MESSAGE, statusCode: 501 } });
    }

    const parsed = grantBodySchema.safeParse(request.body);
    if (!parsed.success) {
      return reply
        .status(400)
        .send({ error: { message: parsed.error.issues[0]?.message ?? "Invalid input.", statusCode: 400 } });
    }

    try {
      const grant = await opts.keyGrantService.requestContentKeyGrant({
        subscriberDid: request.session!.did,
        subjectUri: parsed.data.subjectUri,
      });
      return reply.status(200).send({
        subjectUri: grant.subjectUri,
        algorithm: grant.algorithm,
        contentKey: grant.contentKeyBase64,
        expiresAt: grant.expiresAt.toISOString(),
      });
    } catch (error) {
      if (error instanceof ContentKeyNotFoundError) {
        return reply.status(404).send({ error: { message: "No such gated content.", statusCode: 404 } });
      }
      if (error instanceof KeyGrantDeniedError) {
        return reply
          .status(403)
          .send({ error: { message: "You don't have access to this content.", statusCode: 403, reason: error.reason } });
      }
      throw error;
    }
  });

  /**
   * `POST /creators/me/content-keys/export` — the creator's own recovery path
   * for their gated content keys (docs/creator-key-recovery.md). Returns a
   * versioned export file whose payload is encrypted under a passphrase the
   * creator supplies; openable offline with the format spec or
   * `packages/media`'s open-key-export CLI, without foryour.fans.
   *
   * Only the session's own DID is exported, never a DID from the request.
   * The passphrase is used once to derive a wrapping key and is never stored
   * or logged. Per-IP rate limited because each export runs scrypt.
   */
  app.post(
    "/creators/me/content-keys/export",
    {
      preHandler: [requireSession, requireCsrf],
      config: { rateLimit: { max: opts.exportRateLimitMax ?? 5, timeWindow: "1 minute" } },
    },
    async (request, reply) => {
      if (!opts.keyGrantService) {
        return reply.status(501).send({ error: { message: NOT_ENABLED_MESSAGE, statusCode: 501 } });
      }

      const parsed = exportBodySchema.safeParse(request.body);
      if (!parsed.success) {
        return reply
          .status(400)
          .send({ error: { message: parsed.error.issues[0]?.message ?? "Invalid input.", statusCode: 400 } });
      }

      const creatorDid = request.session!.did;
      const keys = await opts.keyGrantService.listOwnContentKeys(creatorDid);
      if (!keys) {
        return reply.status(404).send({ error: { message: "Not a creator yet.", statusCode: 404 } });
      }

      const file = await createKeyExport({ creatorDid, keys }, [passphraseRecipient(parsed.data.passphrase)]);
      const date = file.createdAt.slice(0, 10);

      return reply
        .status(200)
        .header("cache-control", "no-store")
        .header("content-disposition", `attachment; filename="foryour-fans-content-keys-${date}.json"`)
        .send(file);
    },
  );
}
