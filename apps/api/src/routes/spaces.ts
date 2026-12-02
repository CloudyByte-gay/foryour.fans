import {
  AUDIENCE_SPACE_TYPE,
  MANAGEDSPACE_CHECK_ACCESS_LXM,
  SpaceServiceAuthError,
  parseSpaceRef,
  verifyCheckAccessAuth,
  type JtiReplayGuard,
  type SigningKeyResolver,
} from "@foryour-fans/atproto";
import type { PrismaClient } from "@foryour-fans/database";
import { evaluateSpaceAccess, isKnownSpaceAuthority } from "@foryour-fans/subscriptions";
import type { SpacesMetrics } from "../metrics.js";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { z } from "zod";

export interface SpacesRoutesOptions {
  prisma: PrismaClient;
  redis: Redis;
  /** Our `did#serviceId` — the `managingApp` in every audience space's policy. */
  managingApp: string;
  allowedClientIds: readonly string[];
  /** The opt-in creator cohort. A creator outside it is never a known authority. */
  creatorCohort: readonly string[];
  resolveSigningKey: SigningKeyResolver;
  /** Per-IP limit. Space hosts call once per credential mint and per write notification. */
  rateLimitMax?: number;
  metrics?: SpacesMetrics;
}

const querySchema = z.object({
  space: z.string().min(1).max(2048),
  repo: z.string().min(1).max(2048).optional(),
  clientId: z.string().min(1).max(2048).optional(),
});

/** Redis-backed single-use check for service-auth `jti`s, kept until the token expires. */
export function redisReplayGuard(redis: Redis): JtiReplayGuard {
  return async (jti, expiresAtSec) => {
    const ttl = Math.max(1, Math.ceil(expiresAtSec - Date.now() / 1000) + 5);
    const result = await redis.set(`spaces:checkAccess:jti:${jti}`, "1", "EX", ttl, "NX");
    return result === "OK";
  };
}

function xrpcError(status: number, error: string, message: string) {
  return { status, body: { error, message } };
}

/**
 * `GET /xrpc/com.atproto.managedspace.checkAccess` — the managing-app side of
 * a creator's managedspace audience space (proposal 0016; reference PDS
 * 0.6.1 `SpacePolicyManager.checkAccess`). The creator's PDS calls this when
 * minting a space credential and on every write notification, and fails
 * closed (UpstreamFailure) if we don't answer within 10 s.
 *
 * Registered only when ATPROTO_SPACES_ENABLED (see app.ts). Not behind the
 * session plugin: the caller is a PDS, authenticated by service auth.
 *
 * Never logs DIDs or the space URI (subscriber identities stay out of logs);
 * only the decision and its reason.
 */
export async function spacesRoutes(app: FastifyInstance, opts: SpacesRoutesOptions): Promise<void> {
  const replayGuard = redisReplayGuard(opts.redis);

  app.get(
    `/xrpc/${MANAGEDSPACE_CHECK_ACCESS_LXM}`,
    { config: { rateLimit: { max: opts.rateLimitMax ?? 6000, timeWindow: "1 minute" } } },
    async (request, reply) => {
      reply.header("cache-control", "no-store");

      let authorityDid: string;
      try {
        authorityDid = await verifyCheckAccessAuth({
          authorization: request.headers.authorization,
          managingApp: opts.managingApp,
          isKnownAuthority: async (did) =>
            opts.creatorCohort.includes(did) && (await isKnownSpaceAuthority(opts.prisma, did)),
          resolveSigningKey: opts.resolveSigningKey,
          replayGuard,
        });
      } catch (error) {
        if (error instanceof SpaceServiceAuthError) {
          request.log.info({ code: error.code }, "spaces checkAccess: service auth rejected");
          const { status, body } = xrpcError(
            401,
            error.code === "AuthMissing" ? "AuthenticationRequired" : error.code,
            error.message,
          );
          return reply.status(status).send(body);
        }
        throw error;
      }

      const parsed = querySchema.safeParse(request.query);
      if (!parsed.success) {
        const { status, body } = xrpcError(400, "InvalidRequest", parsed.error.issues[0]?.message ?? "Invalid params.");
        return reply.status(status).send(body);
      }

      const ref = parseSpaceRef(parsed.data.space);
      if (!ref || ref.spaceType !== AUDIENCE_SPACE_TYPE) {
        request.log.info({ reason: "unknown-space" }, "spaces checkAccess: denied");
        opts.metrics?.checkAccessDecisions.inc({ decision: "denied", reason: "unknown-space" });
        return reply.status(200).send({ read: false, write: false });
      }

      const decision = await evaluateSpaceAccess(opts.prisma, {
        authorityDid,
        spaceUri: ref.uri,
        spaceAuthorityDid: ref.spaceDid,
        repoDid: parsed.data.repo,
        clientId: parsed.data.clientId,
        allowedClientIds: opts.allowedClientIds,
        managingApp: opts.managingApp,
      });
      request.log.info(
        { reason: decision.reason, read: decision.read, write: decision.write },
        "spaces checkAccess: decided",
      );
      opts.metrics?.checkAccessDecisions.inc({ decision: decision.read ? "allowed" : "denied", reason: decision.reason });
      return reply.status(200).send({ read: decision.read, write: decision.write });
    },
  );
}
