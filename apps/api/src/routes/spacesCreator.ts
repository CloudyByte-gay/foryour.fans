import { randomBytes } from "node:crypto";
import {
  BASE_OAUTH_SCOPE,
  creatorSpacesScope,
  isSupportedSpacesHost,
  resolveDid,
  type OAuthClientLike,
} from "@foryour-fans/atproto";
import { KeyVaultNotSetUpError, MIN_VAULT_PASSPHRASE_LENGTH, spacesRoutingFor, type CreatorKeyVault } from "@foryour-fans/content";
import { KeyExportError } from "@foryour-fans/media";
import { z } from "zod";
import type { PrismaClient, SpacesMigrationState } from "@foryour-fans/database";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { requireCsrf, requireSession } from "../plugins/session.js";
import { OAUTH_COOKIE, OAUTH_INTENT_PREFIX } from "./auth.js";

/**
 * Spaces step 05b: what a creator sees and does about private storage.
 *
 *   GET  /creators/me/spaces          status (never space URIs or keys)
 *   POST /creators/me/spaces/consent  start the re-consent that grants the
 *                                     `space:` scope (same callback as login)
 *   POST /creators/me/key-vault       set up (or replace) the recovery key and
 *                                     fill the creator's key vault
 *   POST /creators/me/key-vault/restore  put back keys we lost, from the vault
 *
 * The key-vault routes take the creator's passphrase. It is used for that
 * one request and never stored or logged (request bodies aren't logged);
 * each request runs scrypt, so they're rate limited.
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
  /** Present only with Spaces content. */
  keyVault?: CreatorKeyVault;
  /** Per-IP limit on the passphrase routes (each runs scrypt). */
  vaultRateLimitMax?: number;
  /**
   * Resolves a DID's PDS URL from its DID document. Used when a creator row
   * has none yet: only the ingester and logins record it. Defaults to
   * @foryour-fans/atproto's resolveDid; tests pass a fake.
   */
  resolvePdsUrl?: (did: string) => Promise<string | null>;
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
  /** The creator's key vault: a sealed copy of each content key in their own account. */
  keyVault: { setUp: boolean; setUpAt: string | null; keys: number; inVault: number } | null;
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

/** True if an OAuth scope string includes every creator space permission (audience spaces and key vault). */
export function grantsCreatorSpaces(scope: string | undefined): boolean {
  if (!scope) return false;
  const granted = new Set(scope.split(/\s+/));
  return creatorSpacesScope()
    .split(" ")
    .every((p) => granted.has(p));
}

export async function spacesCreatorRoutes(app: FastifyInstance, options: SpacesCreatorRoutesOptions): Promise<void> {
  const { prisma, redis, oauthClient, isProduction } = options;

  const resolvePdsUrl = options.resolvePdsUrl ?? (async (did: string) => (await resolveDid(did)).pdsUrl);

  /** The creator, with `pdsUrl` filled in from their DID document if it was never recorded. */
  const findCreator = async (did: string) => {
    const creator = await prisma.creator.findUnique({ where: { did } });
    if (!creator || creator.pdsUrl) return creator;
    const pdsUrl = await resolvePdsUrl(did).catch(() => null);
    return pdsUrl ? prisma.creator.update({ where: { id: creator.id }, data: { pdsUrl } }) : creator;
  };

  const eligibility = (creator: { did: string; pdsUrl: string | null }): CreatorSpacesStatus["unavailableReason"] => {
    if (!options.contentEnabled) return "not-enabled";
    if (!options.creatorCohort.includes(creator.did)) return "not-in-early-access";
    if (!creator.pdsUrl || !isSupportedSpacesHost(creator.pdsUrl, options.supportedHosts)) return "host-not-supported";
    return undefined;
  };

  app.get("/creators/me/spaces", { preHandler: [requireSession] }, async (request, reply) => {
    const creator = await findCreator(request.session!.did);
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
      keyVault: options.keyVault && !unavailableReason ? await options.keyVault.status(creator.id) : null,
    };
    return status;
  });

  app.post("/creators/me/spaces/consent", { preHandler: [requireSession, requireCsrf] }, async (request, reply) => {
    const creator = await findCreator(request.session!.did);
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

  const passphraseBody = z.object({ passphrase: z.string().min(MIN_VAULT_PASSPHRASE_LENGTH, `Use at least ${MIN_VAULT_PASSPHRASE_LENGTH} characters.`).max(1024) });
  const vaultRoute = { preHandler: [requireSession, requireCsrf], config: { rateLimit: { max: options.vaultRateLimitMax ?? 5, timeWindow: "1 minute" } } };

  /** Resolves the session's creator for a vault route, or replies with why not. */
  const vaultCreator = async (request: FastifyRequest, reply: FastifyReply) => {
    if (!options.keyVault) {
      void reply.status(501).send({ error: { message: "Key vaults aren't available.", statusCode: 501 } });
      return null;
    }
    const creator = await findCreator(request.session!.did);
    if (!creator) {
      void reply.status(404).send({ error: { message: "Not a creator yet.", statusCode: 404 } });
      return null;
    }
    if (eligibility(creator)) {
      void reply.status(409).send({ error: { message: "Private storage on your account isn't available to you yet.", statusCode: 409 } });
      return null;
    }
    return creator;
  };

  app.post("/creators/me/key-vault", vaultRoute, async (request, reply) => {
    const creator = await vaultCreator(request, reply);
    if (!creator) return reply;
    const body = passphraseBody.safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({ error: { message: body.error.issues[0]?.message ?? "Invalid input.", statusCode: 400 } });
    }
    try {
      const result = await options.keyVault!.setUp(creator.id, body.data.passphrase);
      return { ...(await options.keyVault!.status(creator.id)), written: result.written, failed: result.failed };
    } catch (error) {
      request.log.warn({ err: error }, "key vault set-up failed");
      return reply
        .status(502)
        .send({ error: { message: "Couldn't write to your account. Check you've given permission, then try again.", statusCode: 502 } });
    }
  });

  app.post("/creators/me/key-vault/restore", vaultRoute, async (request, reply) => {
    const creator = await vaultCreator(request, reply);
    if (!creator) return reply;
    const body = passphraseBody.safeParse(request.body);
    if (!body.success) {
      return reply.status(400).send({ error: { message: body.error.issues[0]?.message ?? "Invalid input.", statusCode: 400 } });
    }
    try {
      return await options.keyVault!.restore(creator.id, body.data.passphrase);
    } catch (error) {
      if (error instanceof KeyVaultNotSetUpError) {
        return reply.status(404).send({ error: { message: "There's no key vault in your account yet.", statusCode: 404 } });
      }
      if (error instanceof KeyExportError) {
        return reply.status(403).send({ error: { message: "That passphrase doesn't open your key vault.", statusCode: 403 } });
      }
      request.log.warn({ err: error }, "key vault restore failed");
      return reply.status(502).send({ error: { message: "Couldn't read your account. Try again.", statusCode: 502 } });
    }
  });
}
