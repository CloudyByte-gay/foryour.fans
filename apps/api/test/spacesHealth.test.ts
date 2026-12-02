import { randomUUID } from "node:crypto";
import { Registry } from "prom-client";
import { afterAll, describe, expect, it } from "vitest";
import { registerSpacesHealthGauges } from "../src/metrics.js";
import { prisma } from "./helpers.js";

/** Step 06f: the DB-backed Spaces health gauges move with the state they report. */
const did = `did:plc:health${randomUUID().replace(/-/g, "").slice(0, 16)}`;

afterAll(async () => {
  await prisma.contentKey.deleteMany({ where: { creator: { did } } });
  await prisma.audienceSpace.deleteMany({ where: { creator: { did } } });
  await prisma.creator.deleteMany({ where: { did } });
  await prisma.user.deleteMany({ where: { did } });
  await prisma.$disconnect();
});

async function value(registry: Registry, name: string, labels: Record<string, string> = {}): Promise<number> {
  const metric = (await registry.getMetricsAsJSON()).find((m) => m.name === name)!;
  const entry = (metric.values as Array<{ labels: Record<string, string>; value: number }>).find((v) =>
    Object.entries(labels).every(([k, l]) => v.labels[k] === l),
  );
  return entry?.value ?? 0;
}

describe("Spaces health gauges", () => {
  it("count lifecycle issues, failing syncs and keys waiting for a vault, without identities", async () => {
    const registry = new Registry();
    registerSpacesHealthGauges(registry, prisma);
    const base = {
      notFound: await value(registry, "spaces_lifecycle_issues", { issue: "not-found" }),
      failing: await value(registry, "spaces_sync_failing"),
      pending: await value(registry, "spaces_key_vault_pending"),
    };

    const user = await prisma.user.create({ data: { did } });
    const creator = await prisma.creator.create({ data: { userId: user.id, did, keyVaultPublicKey: "pub-A" } });
    const space = await prisma.audienceSpace.create({
      data: {
        creatorId: creator.id,
        authorityDid: did,
        spaceType: "fans.foryour.audience",
        skey: "3health",
        spaceUri: `at:space/${did}/fans.foryour.audience/3health`,
        audience: "SUBSCRIBERS",
        managingApp: "did:web:x#y",
        lifecycleIssue: "not-found",
      },
    });
    await prisma.spaceRepoSync.create({ data: { audienceSpaceId: space.id, repoDid: did, consecutiveFailures: 2 } });
    for (const [i, recipient] of (["pub-A", "pub-OLD", null] as const).entries()) {
      await prisma.contentKey.create({
        data: { creatorId: creator.id, subjectUri: `${space.spaceUri}/${did}/fans.foryour.post/3h${i}`, subjectType: "post", wrappedKey: "w", audience: "SUBSCRIBERS", vaultRecipient: recipient },
      });
    }

    expect(await value(registry, "spaces_lifecycle_issues", { issue: "not-found" })).toBe(base.notFound + 1);
    expect(await value(registry, "spaces_sync_failing")).toBe(base.failing + 1);
    expect(await value(registry, "spaces_key_vault_pending")).toBe(base.pending + 2);
    const text = await registry.metrics();
    expect(text).not.toContain(did);
    expect(text).not.toContain(space.spaceUri);
  });
});
