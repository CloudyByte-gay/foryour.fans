import { randomBytes } from "node:crypto";
import {
  BASE_OAUTH_SCOPE,
  creatorSpacesScope,
  isSupportedSpacesHost,
  type OAuthClientLike,
} from "@foryour-fans/atproto";
import { spacesRoutingFor } from "@foryour-fans/content";
import type { PrismaClient, SpacesMigrationState } from "@foryour-fans/database";
import type { FastifyInstance } from "fastify";
import type { Redis } from "ioredis";
import { requireCsrf, requireSession } from "../plugins/session.js";
import { OAUTH_COOKIE, OAUTH_INTENT_PREFIX } from "./auth.js";

/**
 * Spaces step 05b: what a creator sees and does about private storage.
 *
 *   GET  /creators/me/spaces          status (never space URIs or keys)
 *   POST /creators/me/spaces/consent  start the re-consent that grants the
 *                                     `space:` scope (same callback as login)
 *
 * Registered only when ATPROTO_SPACES_ENABLED (refused in production).
 * Moving existing posts is operator-run (`migrate:spaces`); creators see
 * where it stands, not the controls.
 */
export interface SpacesCreatorRoutesOptions {
  prisma: PrismaClient;
  redis: Redis;
  oauthClient: OAuthClientLike;
  isProduction: boolean;
  /** ATPROTO_SPACES_CONTENT_ENABLED: whether posts can be stored in spaces at all. */
  contentEnabled: boolean;
  creatorCohort: readonly string[];
  supportedHosts: readonly string[];
}

/** Where the creator's private-storage move stands, in creator terms. */
export type CreatorMoveStatus = "not-started" | "copying" | "ready" | "switching" | "done" | "needs-attention";

export interface CreatorSpacesStatus {
  /** Private storage is offered to this creator (cohort + a supported host). */
  available: boolean;
  /** Why not, if not. */
  unavailableReason?: "not-enabled" | "not-in-early-access" | "host-not-supported";
  /** Whether the creator's sign-in carries the permission spaces need. */
  permission: "granted" | "not-granted" | "sign-in-expired";
  /** Where new subscriber-only posts go right now. */
  newPostsStoredIn: "your-account" | "foryour-fans";
  move: {
    status: CreatorMoveStatus;
    /** Posts copied and checked, out of those being moved. */
    postsReady: number;
    postsTotal: number;
    /** Posts that can't be moved yet (e.g. video over 5 MB). */
    postsHeldBack: number;
    switchedAt: string | null;
  };
}

const MOVE_STATUS: Record<SpacesMigrationState, CreatorMoveStatus> = {
  COPYING: "copying",
  VERIFIED: "ready",
  CUTTING_OVER: "switching",
  ROLLING_BACK: "switching",
  SPACES_PRIMARY: "done",
  BLOCKED: "needs-attention",
  RETIRED: "done",
};

/** True if an OAuth scope string includes the creator space permission. */
export function grantsCreatorSpaces(scope: string | undefined): boolean {
  if (!scope) return false;
  return scope.split(/\s+/).includes(creatorSpacesScope());
}

export async function spacesCreatorRoutes(app: FastifyInstance, options: SpacesCreatorRoutesOptions): Promise<void> {
  const { prisma, redis, oauthClient, isProduction } = options;

  const eligibility = (creator: { did: string; pdsUrl: string | null }): CreatorSpacesStatus["unavailableReason"] => {
    if (!options.contentEnabled) return "not-enabled";
    if (!options.creatorCohort.includes(creator.did)) return "not-in-early-access";
    if (!creator.pdsUrl || !isSupportedSpacesHost(creator.pdsUrl, options.supportedHosts)) return "host-not-supported";
    return undefined;
  };

  app.get("/creators/me/spaces", { preHandler: [requireSession] }, async (request, reply) => {
    const creator = await prisma.creator.findUnique({ where: { did: request.session!.did } });
    if (!creator) {
      return reply.status(404).send({ error: { message: "Not a creator yet.", statusCode: 404 } });
    }
    const unavailableReason = eligibility(creator);

    let permission: CreatorSpacesStatus["permission"] = "sign-in-expired";
    try {
      const session = await oauthClient.restore(creator.did);
      // Read the stored grant; don't force a refresh just to look.
      const info = typeof session.getTokenInfo === "function" ? await session.getTokenInfo(false) : undefined;
      permission = grantsCreatorSpaces(info?.scope) ? "granted" : "not-granted";
    } catch {
      permission = "sign-in-expired";
    }

    const migration = await prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
    const move: CreatorSpacesStatus["move"] = {
      status: migration ? MOVE_STATUS[migration.state] : "not-started",
      postsReady: 0,
      postsTotal: 0,
      postsHeldBack: 0,
      switchedAt: migration?.cutoverAt?.toISOString() ?? null,
    };
    if (migration) {
      const rows = await prisma.spacesMigrationItem.groupBy({
        by: ["state"],
        where: { migrationId: migration.id, kind: "post", state: { not: "REMOVED" } },
        _count: true,
      });
      for (const r of rows) {
        move.postsTotal += r._count;
        if (r.state === "VERIFIED") move.postsReady += r._count;
        if (r.state === "BLOCKED") move.postsHeldBack += r._count;
      }
    }

    const routing = await spacesRoutingFor(prisma, creator.id);
    const status: CreatorSpacesStatus = {
      available: !unavailableReason,
      ...(unavailableReason ? { unavailableReason } : {}),
      permission,
      newPostsStoredIn: !unavailableReason && routing !== "private" ? "your-account" : "foryour-fans",
      move,
    };
    return status;
  });

  app.post("/creators/me/spaces/consent", { preHandler: [requireSession, requireCsrf] }, async (request, reply) => {
    const creator = await prisma.creator.findUnique({ where: { did: request.session!.did } });
    if (!creator) {
      return reply.status(404).send({ error: { message: "Not a creator yet.", statusCode: 404 } });
    }
    if (eligibility(creator)) {
      return reply
        .status(409)
        .send({ error: { message: "Private storage on your account isn't available to you yet.", statusCode: 409 } });
    }
    const state = randomBytes(16).toString("hex");
    try {
      const url = await oauthClient.authorize(creator.did, {
        state,
        scope: `${BASE_OAUTH_SCOPE} ${creatorSpacesScope()}`,
      });
      // The callback only accepts this grant for the same account.
      await redis.set(`${OAUTH_INTENT_PREFIX}${state}`, JSON.stringify({ kind: "spaces-consent", did: creator.did }), "EX", 600);
      reply.setCookie(OAUTH_COOKIE, state, { httpOnly: true, secure: isProduction, sameSite: "lax", path: "/", maxAge: 600 });
      return { redirectUrl: url.toString() };
    } catch (error) {
      request.log.warn({ err: error }, "failed to start spaces consent");
      return reply.status(502).send({ error: { message: "Couldn't reach your account's server. Try again.", statusCode: 502 } });
    }
  });
}
