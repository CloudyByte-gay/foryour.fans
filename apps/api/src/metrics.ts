import { collectDefaultMetrics, Counter, Gauge, Histogram, Registry } from "prom-client";
import type { PrismaClient } from "@foryour-fans/database";
import type { FastifyInstance } from "fastify";

export interface Metrics {
  registry: Registry;
  httpRequestDuration: Histogram<"method" | "route" | "status_code">;
  spaces: SpacesMetrics;
}

/**
 * Spaces step 05d: private-safe counters. Labels are small fixed sets
 * (outcome, decision, reason), never a DID, post, space or client id.
 * Alert and stop thresholds: docs/spaces-canary-runbook.md.
 */
export interface SpacesMetrics {
  /** Space post bodies an entitled viewer asked for: revealed, or unavailable (no cache/key, stale, undecryptable). */
  postBodies: Counter<"outcome">;
  /** Writes refused because the creator's content was fenced for cutover/rollback. */
  fenceRefusals: Counter<string>;
  /** checkAccess answers to space hosts. */
  checkAccessDecisions: Counter<"decision" | "reason">;
}

/**
 * Phase 15 (Production Hardening) — "Implement: metrics". Deliberately a
 * FRESH Registry per call, never prom-client's process-wide default
 * registry: the automated test suite calls buildApp() (and therefore this)
 * many times per process, and a second `collectDefaultMetrics()` /
 * `new Histogram()` against the same default registry throws ("metric ...
 * has already been registered"). In production there's exactly one
 * buildApp() call (server.ts), so this is still the one registry per
 * process Prometheus expects to scrape.
 */
export function createMetrics(): Metrics {
  const registry = new Registry();
  collectDefaultMetrics({ register: registry });

  const httpRequestDuration = new Histogram({
    name: "http_request_duration_seconds",
    help: "HTTP request duration in seconds, labeled by method, route, and response status code.",
    labelNames: ["method", "route", "status_code"],
    registers: [registry],
  });

  const spaces: SpacesMetrics = {
    postBodies: new Counter({
      name: "spaces_post_bodies_total",
      help: "Space post bodies requested by entitled viewers, by outcome (revealed | unavailable).",
      labelNames: ["outcome"],
      registers: [registry],
    }),
    fenceRefusals: new Counter({
      name: "spaces_fence_refusals_total",
      help: "Writes refused while a creator's content was fenced for a Spaces cutover or rollback.",
      registers: [registry],
    }),
    checkAccessDecisions: new Counter({
      name: "spaces_checkaccess_decisions_total",
      help: "Managing-app checkAccess answers to space hosts, by decision (allowed | denied) and reason.",
      labelNames: ["decision", "reason"],
      registers: [registry],
    }),
  };

  return { registry, httpRequestDuration, spaces };
}

/**
 * Step 06f: Spaces health gauges, read from the database at scrape time so
 * problems found by the separate sync worker are visible on this endpoint
 * too. Labels are fixed issue names; never a DID or space.
 *
 * - `spaces_lifecycle_issues{issue}`: ACTIVE spaces with an open lifecycle
 *   issue (not-found, deleted awaiting confirmation, policy-drift, policy-type).
 * - `spaces_sync_failing`: space repos whose last pull failed.
 * - `spaces_key_vault_pending`: content keys of creators with a key vault
 *   that aren't sealed into it yet.
 *
 * Suggested alerts are in docs/spaces-canary-runbook.md.
 */
export const LIFECYCLE_ISSUES = ["not-found", "deleted", "policy-drift", "policy-type"] as const;

export function registerSpacesHealthGauges(registry: Registry, prisma: PrismaClient): void {
  new Gauge({
    name: "spaces_lifecycle_issues",
    help: "ACTIVE audience spaces with an open lifecycle issue, by issue.",
    labelNames: ["issue"],
    registers: [registry],
    async collect() {
      const rows = await prisma.audienceSpace.groupBy({
        by: ["lifecycleIssue"],
        where: { status: "ACTIVE", lifecycleIssue: { not: null } },
        _count: true,
      });
      for (const issue of LIFECYCLE_ISSUES) {
        this.set({ issue }, rows.find((r) => r.lifecycleIssue === issue)?._count ?? 0);
      }
    },
  });
  new Gauge({
    name: "spaces_sync_failing",
    help: "Space repos whose most recent sync pull failed.",
    registers: [registry],
    async collect() {
      this.set(await prisma.spaceRepoSync.count({ where: { consecutiveFailures: { gt: 0 } } }));
    },
  });
  new Gauge({
    name: "spaces_key_vault_pending",
    help: "Content keys of creators with a key vault that are not sealed into it yet.",
    registers: [registry],
    async collect() {
      const [row] = await prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*)::bigint AS n
        FROM content_keys k JOIN creators c ON c.id = k."creatorId"
        WHERE c."keyVaultPublicKey" IS NOT NULL
          AND k."vaultRecipient" IS DISTINCT FROM c."keyVaultPublicKey"`;
      this.set(Number(row?.n ?? 0));
    },
  });
}

export interface MetricsRoutesOptions {
  registry: Registry;
}

/**
 * GET /metrics — a Prometheus scrape target. Registered directly on the
 * root app instance, outside the session-resolving scope and exempt from
 * rate limiting, for the same reasons as /health and /ready (see app.ts):
 * a scraper polls on a fixed interval and must never depend on Redis
 * session lookups or be throttled. Deliberately unauthenticated at the
 * application layer — a real deployment restricts this route at the
 * network/ingress level (internal-only, never internet-facing), which is
 * how Prometheus scraping is conventionally secured, rather than adding an
 * app-level credential that would complicate every scrape config.
 */
export async function metricsRoutes(app: FastifyInstance, { registry }: MetricsRoutesOptions): Promise<void> {
  app.get("/metrics", { config: { rateLimit: false } }, async (request, reply) => {
    reply.header("content-type", registry.contentType);
    return registry.metrics();
  });
}
