import { randomUUID } from "node:crypto";
import { Secp256k1Keypair } from "@atproto/crypto";
import { createServiceJwt } from "@atproto/xrpc-server";
import { MANAGEDSPACE_CHECK_ACCESS_LXM } from "@foryour-fans/atproto";
import rateLimit from "@fastify/rate-limit";
import { generateContentKey, unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import { KeyGrantService, registerAudienceSpace } from "@foryour-fans/subscriptions";
import Fastify, { type FastifyInstance } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { spacesRoutes } from "../../src/routes/spaces.js";
import { prisma, redis } from "../helpers.js";

/**
 * Spaces step 06e: checkAccess load (readiness gap 6). Opt-in:
 *
 *   pnpm --filter @foryour-fans/api test:spaces-load
 *
 * The real route over real HTTP: service-auth verification (ES256K), the
 * Redis jti replay guard and the Postgres entitlement decision, against
 * SUBSCRIBERS synthetic subscribers. DID resolution is stubbed (the real
 * resolver is cached since 06e; an uncached one adds a PLC round trip).
 * JWTs are signed before timing: signing is the PDS's cost, not ours.
 *
 * Prints a table; record results in docs/spaces-load.md.
 */
const SUBSCRIBERS = Number(process.env.SPACES_LOAD_SUBSCRIBERS ?? 10_000);
const REQUESTS = Number(process.env.SPACES_LOAD_REQUESTS ?? 3_000);
const MANAGING_APP = "did:web:load.foryour.test#foryour_fans_spaces";
const CLIENT = "https://load.foryour.test/oauth/client-metadata.json";

const creatorDid = `did:plc:load${randomUUID().replace(/-/g, "").slice(0, 18)}`;
const fanDids: string[] = [];
let key: Secp256k1Keypair;
let spaceUri: string;
let creatorId: string;

function app(withRateLimit: boolean): FastifyInstance {
  const a = Fastify({ logger: false });
  if (withRateLimit) {
    // As app.ts registers it: Redis-backed, keyed by IP.
    // A fresh namespace per run, so no shared Redis state is touched or reused.
    void a.register(rateLimit, {
      global: true,
      max: 300,
      timeWindow: "1 minute",
      redis,
      nameSpace: `spaces-load-${randomUUID()}-`,
      keyGenerator: (r) => r.ip,
    });
  }
  void a.register(spacesRoutes, {
    prisma,
    redis,
    managingApp: MANAGING_APP,
    allowedClientIds: [CLIENT],
    creatorCohort: [creatorDid],
    resolveSigningKey: async () => key.did(),
  });
  return a;
}

async function jwts(n: number): Promise<string[]> {
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(await createServiceJwt({ iss: creatorDid, aud: MANAGING_APP, lxm: MANAGEDSPACE_CHECK_ACCESS_LXM, keypair: key }));
  }
  return out;
}

function pct(sorted: number[], p: number): number {
  return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]!;
}

async function run(base: string, tokens: string[], repoFor: (i: number) => string, concurrency: number) {
  const latencies: number[] = [];
  const statuses = new Map<string, number>();
  let next = 0;
  const started = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const i = next++;
        if (i >= tokens.length) return;
        const q = new URLSearchParams({ space: spaceUri, repo: repoFor(i), clientId: CLIENT });
        const t0 = performance.now();
        const res = await fetch(`${base}/xrpc/${MANAGEDSPACE_CHECK_ACCESS_LXM}?${q}`, {
          headers: { authorization: `Bearer ${tokens[i]}` },
        });
        const body = (await res.json()) as { read?: boolean };
        latencies.push(performance.now() - t0);
        const k = res.status === 200 ? `200 read=${body.read}` : String(res.status);
        statuses.set(k, (statuses.get(k) ?? 0) + 1);
      }
    }),
  );
  const seconds = (performance.now() - started) / 1000;
  latencies.sort((a, b) => a - b);
  return {
    concurrency,
    requests: tokens.length,
    rps: Math.round(tokens.length / seconds),
    p50: +pct(latencies, 50).toFixed(1),
    p95: +pct(latencies, 95).toFixed(1),
    p99: +pct(latencies, 99).toFixed(1),
    statuses: Object.fromEntries(statuses),
  };
}

beforeAll(async () => {
  key = await Secp256k1Keypair.create();
  const user = await prisma.user.create({ data: { did: creatorDid, handle: `${creatorDid.slice(-8)}.load.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did: creatorDid } });
  creatorId = creator.id;
  const tier = await prisma.subscriptionTier.create({
    data: { creatorId, name: "Members", priceCents: 500, currency: "usd", atRkey: `t${randomUUID()}` },
  });
  spaceUri = (await registerAudienceSpace(prisma, { creatorId, audience: "SUBSCRIBERS", managingApp: MANAGING_APP })).spaceUri;

  // Synthetic subscribers, in batches.
  const periodEnd = new Date(Date.now() + 30 * 86_400_000);
  for (let start = 0; start < SUBSCRIBERS; start += 1000) {
    const batch = Array.from({ length: Math.min(1000, SUBSCRIBERS - start) }, (_, j) => `did:plc:loadfan${creatorDid.slice(-6)}${start + j}`);
    fanDids.push(...batch);
    await prisma.user.createMany({ data: batch.map((did) => ({ did })) });
    const users = await prisma.user.findMany({ where: { did: { in: batch } }, select: { id: true } });
    await prisma.subscription.createMany({
      data: users.map((u) => ({
        subscriberUserId: u.id,
        creatorId,
        tierId: tier.id,
        status: "ACTIVE" as const,
        provider: "fake",
        priceCentsAtSubscription: 500,
        currencyAtSubscription: "usd",
        currentPeriodStart: new Date(),
        currentPeriodEnd: periodEnd,
      })),
    });
  }
  // Fresh planner statistics, as autovacuum would have in production. Without
  // them, right after a bulk insert, the planner can pick the creatorId index
  // and scan every subscription of the creator per check.
  await prisma.$executeRawUnsafe("ANALYZE subscriptions");
  await prisma.$executeRawUnsafe("ANALYZE users");
});

afterAll(async () => {
  await prisma.contentKeyGrant.deleteMany({ where: { contentKey: { creatorId } } });
  await prisma.contentKey.deleteMany({ where: { creatorId } });
  await prisma.subscription.deleteMany({ where: { creatorId } });
  await prisma.user.deleteMany({ where: { did: { in: fanDids } } });
  await prisma.audienceSpace.deleteMany({ where: { creatorId } });
  await prisma.subscriptionTier.deleteMany({ where: { creatorId } });
  await prisma.creator.deleteMany({ where: { id: creatorId } });
  await prisma.user.deleteMany({ where: { did: creatorDid } });
  await prisma.$disconnect();
  redis.disconnect();
});

describe(`checkAccess load (${SUBSCRIBERS} subscribers)`, () => {
  it("throughput and latency without the per-IP limit", async () => {
    const a = app(false);
    const base = await a.listen({ port: 0, host: "127.0.0.1" });
    const results = [];
    try {
      // Warm up connections and caches.
      await run(base, await jwts(200), (i) => fanDids[i % fanDids.length]!, 8);
      for (const concurrency of [1, 16, 64]) {
        results.push({ case: "subscriber (allow)", ...(await run(base, await jwts(REQUESTS), (i) => fanDids[(i * 7919) % fanDids.length]!, concurrency)) });
      }
      results.push({ case: "non-subscriber (deny)", ...(await run(base, await jwts(REQUESTS), (i) => `did:plc:stranger${i}`, 64)) });
    } finally {
      await a.close();
    }
    console.table(results);
    expect(results.every((r) => (r.statuses["200 read=true"] ?? 0) + (r.statuses["200 read=false"] ?? 0) === r.requests)).toBe(true);
    expect(results.slice(0, 3).every((r) => r.statuses["200 read=true"] === r.requests)).toBe(true);
  });

  it("the per-IP limit caps one PDS at 6000 checks a minute", async () => {
    const a = app(true);
    const base = await a.listen({ port: 0, host: "127.0.0.1" });
    let result;
    try {
      result = await run(base, await jwts(6_200), (i) => fanDids[i % fanDids.length]!, 64);
    } finally {
      await a.close();
    }
    console.table([{ case: "one IP, limit on", ...result }]);
    expect(result.statuses["429"]).toBeGreaterThanOrEqual(200);
  });
});

describe(`key grant load (${SUBSCRIBERS} subscribers, step 06f)`, () => {
  it("entitlement + key unwrap + grant record, at increasing concurrency", async () => {
    const WRAP = "load-test-wrap-secret";
    const subjectUri = `${spaceUri}/${creatorDid}/fans.foryour.post/3loadpost`;
    await prisma.contentKey.create({
      data: { creatorId, subjectUri, subjectType: "post", wrappedKey: wrapContentKey(generateContentKey(), WRAP), audience: "SUBSCRIBERS" },
    });
    const grants = new KeyGrantService(prisma, (w) => unwrapContentKey(w, WRAP));
    const results = [];
    for (const concurrency of [1, 16, 64]) {
      const latencies: number[] = [];
      let next = 0;
      let denied = 0;
      const started = performance.now();
      await Promise.all(
        Array.from({ length: concurrency }, async () => {
          for (;;) {
            const i = next++;
            if (i >= REQUESTS) return;
            const t0 = performance.now();
            try {
              await grants.requestContentKeyGrant({ subscriberDid: fanDids[(i * 7919) % fanDids.length]!, subjectUri });
            } catch {
              denied++;
            }
            latencies.push(performance.now() - t0);
          }
        }),
      );
      const seconds = (performance.now() - started) / 1000;
      latencies.sort((a, b) => a - b);
      results.push({
        case: "key grant (allow)",
        concurrency,
        requests: REQUESTS,
        rps: Math.round(REQUESTS / seconds),
        p50: +pct(latencies, 50).toFixed(1),
        p95: +pct(latencies, 95).toFixed(1),
        p99: +pct(latencies, 99).toFixed(1),
        denied,
      });
    }
    console.table(results);
    expect(results.every((r) => r.denied === 0)).toBe(true);
  });
});
