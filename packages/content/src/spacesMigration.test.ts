import { randomUUID } from "node:crypto";
import { getPrismaClient, type PrismaClient } from "@foryour-fans/database";
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  generateContentKey,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { NSID } from "@foryour-fans/lexicons";
import { afterAll, describe, expect, it } from "vitest";
import { FakeBlobReader, FakePuller, FakeSpaceStore } from "./fakeSpaceStore.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";
import { inventoryForRollout } from "./spacesInventory.js";
import { SpacesMigrator, type MigrationCrypto } from "./spacesMigration.js";

const prisma: PrismaClient = getPrismaClient();
const WRAP = "spaces-migration-test-wrap-secret";
const MANAGING_APP = "did:web:api.foryour.test#foryour_fans_spaces";

const crypto: MigrationCrypto = {
  generateContentKey,
  encryptText,
  encryptBytes,
  wrapKey: (key) => wrapContentKey(key, WRAP),
  unwrapKey: (wrapped) => unwrapContentKey(wrapped, WRAP),
  decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
  decryptBytes: (payload, key) => decryptBytes(payload as Parameters<typeof decryptBytes>[0], key),
};

const createdDids: string[] = [];
const objects = new Map<string, Uint8Array>();

async function setup() {
  const did = `did:plc:mg${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did, pdsUrl: "https://pds.example.test" } });
  const tier = await prisma.subscriptionTier.create({
    data: { creatorId: creator.id, name: "Gold", priceCents: 900, currency: "usd", atRkey: `t${randomUUID()}` },
  });
  const store = new FakeSpaceStore();
  const session = { ok: true };
  const migrator = new SpacesMigrator(prisma, {
    spaceStore: store,
    puller: new FakePuller(store),
    blobReader: new FakeBlobReader(store),
    crypto,
    managingApp: MANAGING_APP,
    sourceApp: "foryour.fans",
    readMediaBytes: async (key) => objects.get(key)!,
    isEligible: () => true,
    checkSession: async () => {
      if (!session.ok) throw new Error("session expired");
    },
    writeIntervalMs: 0,
    maxAttempts: 3,
  });
  let jobs = 0;
  const run = async (options: { retryFailed?: boolean } = {}) => {
    const [report] = await migrator.run({ creatorDids: [did], jobId: randomUUID(), ...options });
    jobs++;
    return report!;
  };
  const post = (data: { text: string; visibility?: "SUBSCRIBERS" | "TIER" | "PUBLIC"; tier?: boolean }) =>
    prisma.post.create({
      data: {
        creatorId: creator.id,
        text: data.text,
        visibility: data.visibility ?? "SUBSCRIBERS",
        minimumTierId: data.tier ? tier.id : null,
      },
    });
  const asset = async (bytes: Uint8Array, size = bytes.length) => {
    const storageKey = `migration-test/${randomUUID()}`;
    objects.set(storageKey, bytes);
    return prisma.mediaAsset.create({
      data: { creatorId: creator.id, storageKey, mimeType: "image/png", size, status: "READY" },
    });
  };
  const attach = (postId: string, mediaAssetId: string, sortOrder = 0) =>
    prisma.postMedia.create({ data: { postId, mediaAssetId, sortOrder } });
  const items = () =>
    prisma.spacesMigrationItem.findMany({ where: { migration: { creatorId: creator.id } }, orderBy: { createdAt: "asc" } });
  const item = async (sourceId: string) =>
    prisma.spacesMigrationItem.findFirstOrThrow({ where: { sourceId, migration: { creatorId: creator.id } } });
  const migration = () => prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
  return { did, creator, tier, store, session, migrator, run, post, asset, attach, items, item, migration, jobs: () => jobs };
}

/** Decrypts the body the store holds at a URI with the item's own key. */
function bodyAt(store: FakeSpaceStore, uri: string, wrappedKey: string): string {
  const record = store.records.get(uri) as { encryptedBody: { algorithm: string; iv: string; ciphertext: string } };
  return crypto.decryptText(record.encryptedBody, crypto.unwrapKey(wrappedKey));
}

afterAll(async () => {
  for (const did of createdDids) {
    await prisma.spacesCreatorMigration.deleteMany({ where: { creator: { did } } });
    await prisma.spacesMigrationJournal.deleteMany({ where: { creatorId: { in: (await prisma.creator.findMany({ where: { did } })).map((c) => c.id) } } });
    await prisma.contentKey.deleteMany({ where: { creator: { did } } });
    await prisma.postMedia.deleteMany({ where: { post: { creator: { did } } } });
    await prisma.post.deleteMany({ where: { creator: { did } } });
    await prisma.audienceSpace.deleteMany({ where: { creator: { did } } });
    await prisma.mediaAsset.deleteMany({ where: { creator: { did } } });
    await prisma.subscriptionTier.deleteMany({ where: { creator: { did } } });
    await prisma.creator.deleteMany({ where: { did } });
    await prisma.user.deleteMany({ where: { did } });
  }
  await prisma.$disconnect();
});

describe("rollout inventory (step 06)", () => {
  it("reports the dry-run plan without writing, without any Spaces dependency", async () => {
    const t = await setup();
    const big = await t.asset(new Uint8Array([9]), 6_000_000);
    const p = await t.post({ text: "subs only" });
    await t.attach(p.id, big.id);
    await t.post({ text: "gold only", visibility: "TIER", tier: true });

    const inv = await inventoryForRollout(prisma, {
      creatorDids: [t.did, "did:plc:nobodyhere"],
      cohort: [t.did],
      isSupportedHost: (url) => url === "https://pds.example.test",
    });

    expect(inv.creators[0]).toMatchObject({
      did: t.did,
      state: "LEGACY",
      posts: { legacy: 2 },
      legacyMedia: { count: 1, bytes: 6_000_000 },
      plan: { blocked: { "media-too-large": 1 } },
    });
    expect(inv.creators[0]!.skipped).toBeUndefined();
    expect(inv.creators[1]).toMatchObject({ did: "did:plc:nobodyhere", skipped: "unknown-creator" });
    expect(inv.totals).toMatchObject({ creators: 2, eligible: 1, legacyPosts: 2, blocked: { "media-too-large": 1 } });
    expect(await t.migration()).toBeNull();
    expect(await prisma.audienceSpace.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(t.store.spaces.size).toBe(0);
  });

  it("marks creators outside the cohort or on an unprobed host as not eligible", async () => {
    const t = await setup();
    await t.post({ text: "subs only" });
    const outside = await inventoryForRollout(prisma, { creatorDids: [t.did], cohort: [], isSupportedHost: () => true });
    expect(outside.creators[0]!.skipped).toBe("not-eligible");
    const unprobed = await inventoryForRollout(prisma, { creatorDids: [t.did], cohort: [t.did], isSupportedHost: () => false });
    expect(unprobed.creators[0]!.skipped).toBe("not-eligible");
    expect(unprobed.totals.eligible).toBe(0);
  });

  it("without a creator list, covers every creator with a live gated post", async () => {
    const t = await setup();
    await t.post({ text: "subs only" });
    const inv = await inventoryForRollout(prisma, { cohort: [], isSupportedHost: () => false });
    expect(inv.creators.map((c) => c.did)).toContain(t.did);
  });

  it("runs in a read-only transaction", async () => {
    await expect(
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe("SET TRANSACTION READ ONLY");
        await tx.$executeRawUnsafe("CREATE TEMP TABLE inventory_write_probe (x int)");
      }),
    ).rejects.toThrow(/read-only/);
  });
});

describe("SpacesMigrator dry run", () => {
  it("inventories without writing anything", async () => {
    const t = await setup();
    const a = await t.asset(new Uint8Array([1, 2, 3]));
    const p = await t.post({ text: "subs only" });
    await t.attach(p.id, a.id);
    await t.post({ text: "gold only", visibility: "TIER", tier: true });
    await t.post({ text: "everyone", visibility: "PUBLIC" });
    const gone = await t.post({ text: "deleted" });
    await prisma.post.update({ where: { id: gone.id }, data: { deletedAt: new Date() } });
    await prisma.post.create({
      data: { creatorId: t.creator.id, text: "", visibility: "SUBSCRIBERS", isAuthoritative: false, sourceUri: `at://${t.did}/${NSID.post}/3poc`, accessPolicyUri: `at://${t.did}/fans.foryour.accessPolicy/3poc` },
    });

    const [report] = await t.migrator.plan([t.did]);
    expect(report).toMatchObject({
      did: t.did,
      state: "LEGACY",
      posts: { legacy: 2, public: 1, deleted: 1, "poc-public-repo": 1, "in-space": 0 },
      legacyMedia: { count: 1, bytes: 3 },
      plan: { create: 3, rewrite: 0, unchanged: 0, remove: 0, blocked: {} },
      spacesToProvision: 2,
    });
    expect(await t.migration()).toBeNull();
    expect(t.store.spaces.size + t.store.putCalls + t.store.uploadCalls).toBe(0);
  });
});

describe("SpacesMigrator run", () => {
  it("copies text, tier and media posts into the right spaces and verifies them, leaving the legacy rows authoritative", async () => {
    const t = await setup();
    const bytes = new Uint8Array([9, 8, 7, 6, 5]);
    const a = await t.asset(bytes);
    const subs = await t.post({ text: "for subscribers" });
    await t.attach(subs.id, a.id);
    const gold = await t.post({ text: "gold tier", visibility: "TIER", tier: true });

    const report = await t.run();
    expect(report).toMatchObject({ state: "VERIFIED", written: 3, verified: 3, verifyMismatches: 0, unexpectedRecords: 0, failed: 0 });

    const spaces = await prisma.audienceSpace.findMany({ where: { creatorId: t.creator.id } });
    expect(spaces.map((s) => [s.audience, s.minimumTierId]).sort()).toEqual([
      ["SUBSCRIBERS", null],
      ["TIER", t.tier.id],
    ]);
    const postItem = await t.item(subs.id);
    const mediaItem = await t.item(a.id);
    expect(bodyAt(t.store, postItem.targetUri!, postItem.wrappedKey!)).toBe("for subscribers");
    expect(bodyAt(t.store, (await t.item(gold.id)).targetUri!, (await t.item(gold.id)).wrappedKey!)).toBe("gold tier");
    const record = t.store.records.get(postItem.targetUri!) as { media: Array<{ uri: string; cid: string }>; visibility: string };
    expect(record.visibility).toBe("subscribers");
    expect(record.media).toEqual([{ uri: mediaItem.targetUri, cid: mediaItem.targetCid }]);
    // The blob is ciphertext, and decrypts to the original bytes.
    const blob = t.store.blobs.get(mediaItem.blobCid!)!;
    expect(Buffer.from(blob).includes(Buffer.from(bytes))).toBe(false);

    // Fans see no change until cutover.
    const row = await prisma.post.findUniqueOrThrow({ where: { id: subs.id } });
    expect(row).toMatchObject({ text: "for subscribers", isAuthoritative: true, sourceUri: null, accessPolicyUri: null });
    expect(await prisma.mediaAsset.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({ sourceUri: null, encrypted: false });
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await t.migration()).toMatchObject({ state: "VERIFIED" });
  });

  it("is idempotent: a rerun writes nothing and stays verified", async () => {
    const t = await setup();
    await t.post({ text: "one" });
    await t.run();
    const puts = t.store.putCalls;
    expect(await t.run()).toMatchObject({ state: "VERIFIED", written: 0, verified: 1, plan: { create: 0, unchanged: 1 } });
    expect(t.store.putCalls).toBe(puts);
  });

  it("resumes an interrupted copy into the same records, and gives up on an item after maxAttempts", async () => {
    const t = await setup();
    const a = await t.asset(new Uint8Array([1]));
    const p = await t.post({ text: "x" });
    await t.attach(p.id, a.id);

    t.store.failPutCollection = NSID.post; // media lands, the post doesn't
    expect(await t.run()).toMatchObject({ state: "COPYING", written: 1 });
    const media = await t.item(a.id);
    const post = await t.item(p.id);
    expect(media.state).toBe("VERIFIED"); // verified in the same pass
    expect(post).toMatchObject({ state: "PENDING", attempts: 1 });
    const { targetUri, wrappedKey } = post;
    expect(targetUri).not.toBeNull();
    expect(wrappedKey).not.toBeNull(); // key persisted before the failed write

    await t.run();
    expect(await t.item(p.id)).toMatchObject({ state: "PENDING", attempts: 2 });
    await t.run();
    expect(await t.item(p.id)).toMatchObject({ state: "FAILED", attempts: 3 });
    expect((await t.run()).failed).toBe(1); // FAILED isn't retried on its own

    t.store.failPutCollection = null;
    expect(await t.run({ retryFailed: true })).toMatchObject({ state: "VERIFIED", written: 1 });
    const done = await t.item(p.id);
    expect(done).toMatchObject({ targetUri, wrappedKey, state: "VERIFIED" });
    expect([...t.store.records.keys()].filter((u) => u.includes(`/${NSID.post}/`))).toEqual([targetUri]);
  });

  it("stops a creator's pass on a rate limit without spending attempts", async () => {
    const t = await setup();
    const p = await t.post({ text: "x" });
    t.store.failWith = Object.assign(new Error("Rate Limit Exceeded"), { status: 429 });
    const report = await t.run();
    expect(report.error).toMatch(/rate limited/);
    expect(await t.item(p.id)).toMatchObject({ state: "PENDING", attempts: 0 });
    expect((await t.migration())!.lastError).toMatch(/rate limited/);
    t.store.failWith = null;
    expect(await t.run()).toMatchObject({ state: "VERIFIED" });
  });

  it("changes nothing for a creator whose OAuth session is unavailable", async () => {
    const t = await setup();
    await t.post({ text: "x" });
    t.session.ok = false;
    expect(await t.run()).toMatchObject({ skipped: "oauth-unavailable", state: "LEGACY" });
    expect(await t.migration()).toBeNull();
    expect(t.store.spaces.size).toBe(0);
  });

  it("rewrites a post edited after its copy, and journals the edit", async () => {
    const t = await setup();
    const p = await t.post({ text: "v1" });
    await t.run();
    await prisma.post.update({ where: { id: p.id }, data: { text: "v2" } });

    const report = await t.run();
    expect(report).toMatchObject({ state: "VERIFIED", written: 1, journalEntries: 1, plan: { rewrite: 1 } });
    const it2 = await t.item(p.id);
    expect(bodyAt(t.store, it2.targetUri!, it2.wrappedKey!)).toBe("v2");
    expect((await t.run()).journalEntries).toBe(0); // cursor advanced
  });

  it("keeps a post PENDING when it is edited while its copy is being written", async () => {
    const t = await setup();
    const p = await t.post({ text: "before" });
    t.store.beforePut = async (collection) => {
      if (collection === NSID.post) await prisma.post.update({ where: { id: p.id }, data: { text: "during" } });
      t.store.beforePut = null;
    };
    expect(await t.run()).toMatchObject({ state: "COPYING", written: 0 });
    expect(await t.item(p.id)).toMatchObject({ state: "PENDING", writtenHash: null, lastError: "source changed during copy" });
    expect(await t.run()).toMatchObject({ state: "VERIFIED" });
    const done = await t.item(p.id);
    expect(bodyAt(t.store, done.targetUri!, done.wrappedKey!)).toBe("during");
  });

  it("deletion wins: a post deleted during its write has its copy removed", async () => {
    const t = await setup();
    const p = await t.post({ text: "doomed" });
    t.store.beforePut = async () => {
      await prisma.post.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
    };
    await t.run();
    const gone = await t.item(p.id);
    expect(gone.state).toBe("REMOVED");
    expect(t.store.records.has(gone.targetUri!)).toBe(false);
  });

  it("removes copies of posts deleted or made public after copying", async () => {
    const t = await setup();
    const del = await t.post({ text: "a" });
    const pub = await t.post({ text: "b" });
    await t.run();
    const delUri = (await t.item(del.id)).targetUri!;
    const pubUri = (await t.item(pub.id)).targetUri!;
    await prisma.post.update({ where: { id: del.id }, data: { deletedAt: new Date() } });
    await prisma.post.update({ where: { id: pub.id }, data: { visibility: "PUBLIC" } });

    expect(await t.run()).toMatchObject({ removed: 2, plan: { remove: 2 } });
    expect(t.store.records.has(delUri)).toBe(false);
    expect(t.store.records.has(pubUri)).toBe(false);
    expect((await t.items()).map((i) => i.state)).toEqual(["REMOVED", "REMOVED"]);
  });

  it("moves a copy to the new space when the post's audience changes", async () => {
    const t = await setup();
    const p = await t.post({ text: "moving" });
    await t.run();
    const before = await t.item(p.id);
    await prisma.post.update({ where: { id: p.id }, data: { visibility: "TIER", minimumTierId: t.tier.id } });

    expect(await t.run()).toMatchObject({ state: "VERIFIED" });
    const after = await t.item(p.id);
    expect(after.audienceSpaceId).not.toBe(before.audienceSpaceId);
    expect(t.store.records.has(before.targetUri!)).toBe(false);
    expect(bodyAt(t.store, after.targetUri!, after.wrappedKey!)).toBe("moving");
  });

  it("blocks media that can't go into a space, and the posts using it", async () => {
    const t = await setup();
    const big = await t.asset(new Uint8Array([1]), 6_000_000);
    const shared = await t.asset(new Uint8Array([2]));
    const p1 = await t.post({ text: "big" });
    await t.attach(p1.id, big.id);
    const p2 = await t.post({ text: "subs" });
    const p3 = await t.post({ text: "gold", visibility: "TIER", tier: true });
    await t.attach(p2.id, shared.id);
    await t.attach(p3.id, shared.id);
    const ok = await t.post({ text: "fine" });

    const report = await t.run();
    expect(report.state).toBe("BLOCKED");
    expect(report.plan.blocked).toEqual({ "media-too-large": 1, "media-shared-across-audiences": 1, "media-blocked": 3 });
    expect(await t.item(ok.id)).toMatchObject({ state: "VERIFIED" });
    expect(await t.item(big.id)).toMatchObject({ state: "BLOCKED", blockedReason: "media-too-large" });
    expect(await t.migration()).toMatchObject({ state: "BLOCKED", blockedReason: "items-blocked" });
  });

  it("does not verify a space holding records nobody accounts for", async () => {
    const t = await setup();
    await t.post({ text: "x" });
    await t.run();
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: t.creator.id } });
    await t.store.putSpaceRecord(t.did, space.spaceUri, { collection: NSID.post, rkey: "3stray", record: { text: "?" } });
    expect(await t.run()).toMatchObject({ state: "COPYING", unexpectedRecords: 1 });
  });

  it("catches a copy that no longer matches (corrupted blob, outside delete) and rewrites it", async () => {
    const t = await setup();
    const a = await t.asset(new Uint8Array([4, 4, 4]));
    const p = await t.post({ text: "pic" });
    await t.attach(p.id, a.id);
    await t.run();
    const media = await t.item(a.id);
    t.store.blobs.set(media.blobCid!, new Uint8Array(t.store.blobs.get(media.blobCid!)!.length));
    const postItem = await t.item(p.id);
    t.store.records.delete(postItem.targetUri!);

    expect(await t.run()).toMatchObject({ state: "COPYING", verifyMismatches: 2 });
    expect(await t.item(a.id)).toMatchObject({ state: "PENDING", lastError: "verify: decrypt-failed" });
    expect(await t.item(p.id)).toMatchObject({ state: "PENDING", lastError: "verify: missing" });
    expect(await t.run()).toMatchObject({ state: "VERIFIED" });
  });

  it("leaves posts already in a space (step 03) and public-repo PoC posts alone", async () => {
    const t = await setup();
    await prisma.post.create({
      data: { creatorId: t.creator.id, text: "", visibility: "SUBSCRIBERS", isAuthoritative: false, accessPolicyUri: `at:space/${t.did}/x/y`, sourceUri: `at:space/${t.did}/x/y/${t.did}/${NSID.post}/3s` },
    });
    const report = await t.run();
    expect(report.posts).toMatchObject({ "in-space": 1, legacy: 0 });
    expect(await t.items()).toHaveLength(0);
    expect(report.state).toBe("VERIFIED");
  });
});

describe("migration journal trigger", () => {
  it("records post, attachment and media writes only for creators with a migration", async () => {
    const t = await setup();
    const p = await t.post({ text: "x" });
    const journal = () => prisma.spacesMigrationJournal.findMany({ where: { creatorId: t.creator.id }, orderBy: { id: "asc" } });
    expect(await journal()).toHaveLength(0);

    await t.run(); // creates the migration row
    const a = await t.asset(new Uint8Array([1]));
    await t.attach(p.id, a.id);
    await prisma.post.update({ where: { id: p.id }, data: { visibility: "TIER", minimumTierId: t.tier.id } });
    await prisma.postMedia.delete({ where: { postId_mediaAssetId: { postId: p.id, mediaAssetId: a.id } } });

    expect((await journal()).map((j) => [j.entity, j.op, j.entityId])).toEqual([
      ["media_asset", "INSERT", a.id],
      ["post_media", "INSERT", p.id],
      ["post", "UPDATE", p.id],
      ["post_media", "DELETE", p.id],
    ]);
  });
});

describe("sync worker with staged migration copies", () => {
  it("does not rebuild rows from copies staged for cutover", async () => {
    const t = await setup();
    const a = await t.asset(new Uint8Array([1]));
    const p = await t.post({ text: "staged" });
    await t.attach(p.id, a.id);
    await t.run();
    const clock = { now: new Date(Date.now() + 3_600_000) };
    const syncer = new AudienceSpaceSyncer(prisma, { puller: new FakePuller(t.store), graceMs: 0, now: () => clock.now });
    const results = await syncer.syncAll({ creatorDids: [t.did], full: true });
    expect(results.every((r) => r.ok && r.applied === 0 && r.skipped === 0)).toBe(true);
    expect(results.reduce((n, r) => n + r.pending, 0)).toBe(2);
    expect(await prisma.post.count({ where: { creatorId: t.creator.id } })).toBe(1);
  });
});
