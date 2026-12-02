import { randomUUID } from "node:crypto";
import { getPrismaClient, type PrismaClient } from "@foryour-fans/database";
import { encryptBytes, encryptText, generateContentKey, wrapContentKey } from "@foryour-fans/media";
import { afterAll, describe, expect, it } from "vitest";
import { AtprotoSpacesContentRepository } from "./atprotoSpacesRepository.js";
import { FakePds } from "./fakePds.js";
import { FakeSpaceAdmin, FakeSpaceStore } from "./fakeSpaceStore.js";
import { SpaceLifecycle } from "./spaceLifecycle.js";

const prisma: PrismaClient = getPrismaClient();
const MANAGING_APP = "did:web:api.foryour.test#foryour_fans_spaces";
const WRAP = "space-lifecycle-test-wrap-secret";
const CONFIRM_MS = 10 * 60_000;

const createdDids: string[] = [];
const objects = new Map<string, Uint8Array>();

async function setup() {
  const did = `did:plc:lc${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  const store = new FakeSpaceStore();
  const admin = new FakeSpaceAdmin(store);
  const repo = new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: new FakePds().publish,
    deleteAtRecord: new FakePds().delete,
    readAtRecord: new FakePds().read,
    listAtRecords: new FakePds().list,
    crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (k) => wrapContentKey(k, WRAP) },
    config: { sourceApp: "foryour.fans", gatedContentEnabled: false },
    spaceStore: store,
    managingApp: MANAGING_APP,
    isSpacesCreator: () => true,
    readMediaBytes: async (key) => objects.get(key)!,
  });
  let clock = new Date("2026-12-02T12:00:00Z");
  const lifecycle = new SpaceLifecycle(prisma, { admin, managingApp: MANAGING_APP, confirmMs: CONFIRM_MS, now: () => clock });
  const advance = (ms: number) => (clock = new Date(clock.getTime() + ms));
  const asset = async () => {
    const storageKey = `lifecycle-test/${randomUUID()}`;
    objects.set(storageKey, new Uint8Array([1, 2, 3]));
    return prisma.mediaAsset.create({ data: { creatorId: creator.id, storageKey, mimeType: "image/png", size: 3, status: "READY" } });
  };
  const space = () => prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id }, orderBy: { createdAt: "asc" } });
  return { did, creator, store, admin, repo, lifecycle, advance, asset, space };
}

afterAll(async () => {
  for (const did of createdDids) {
    await prisma.contentKey.deleteMany({ where: { creator: { did } } });
    await prisma.postMedia.deleteMany({ where: { post: { creator: { did } } } });
    await prisma.post.deleteMany({ where: { creator: { did } } });
    await prisma.audienceSpace.deleteMany({ where: { creator: { did } } });
    await prisma.mediaAsset.deleteMany({ where: { creator: { did } } });
    await prisma.creator.deleteMany({ where: { did } });
    await prisma.user.deleteMany({ where: { did } });
  }
  await prisma.$disconnect();
});

describe("SpaceLifecycle", () => {
  it("records a healthy space as ok", async () => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "hi" });
    const [r] = await t.lifecycle.checkAll({ creatorDids: [t.did] });
    expect(r!.outcome).toBe("ok");
    expect(await t.space()).toMatchObject({ status: "ACTIVE", lifecycleIssue: null });
    expect((await t.space()).lifecycleCheckedAt).not.toBeNull();
  });

  it("drops our copy of a deleted space only once the deletion is confirmed", async () => {
    const t = await setup();
    const a = await t.asset();
    const post = await t.repo.createPost({
      creatorId: t.creator.id,
      visibility: "SUBSCRIBERS",
      text: "gone soon",
      media: [{ mediaAssetId: a.id, sortOrder: 0 }],
    });
    const space = await t.space();
    t.admin.deleted.add(space.spaceUri);

    // First report: recorded, nothing dropped.
    expect((await t.lifecycle.checkSpace(space)).outcome).toBe("deleted-unconfirmed");
    expect(await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({ deletedAt: null });
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(2);

    // Still deleted, but inside the confirmation window.
    t.advance(CONFIRM_MS - 1);
    expect((await t.lifecycle.checkSpace(await t.space())).outcome).toBe("deleted-unconfirmed");

    t.advance(1);
    const r = await t.lifecycle.checkSpace(await t.space());
    expect(r).toMatchObject({ outcome: "dropped", dropped: { posts: 1, media: 1, keys: 2 } });

    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(row.deletedAt).not.toBeNull();
    expect(row.spaceBodyCache).toBeNull();
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await prisma.mediaAsset.findUniqueOrThrow({ where: { id: a.id } })).toMatchObject({
      sourceUri: null,
      pdsBlobCid: null,
      encrypted: false,
    });
    expect(await prisma.spaceRepoSync.count({ where: { audienceSpaceId: space.id } })).toBe(0);
    expect(await t.space()).toMatchObject({ status: "DELETED", lifecycleIssue: "deleted" });

    // The audience slot is free: the next gated post gets a new space.
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "fresh" });
    const active = await prisma.audienceSpace.findMany({ where: { creatorId: t.creator.id, status: "ACTIVE" } });
    expect(active).toHaveLength(1);
    expect(active[0]!.spaceUri).not.toBe(space.spaceUri);
    // A DELETED space is no longer checked.
    expect((await t.lifecycle.checkAll({ creatorDids: [t.did] })).map((x) => x.spaceUri)).toEqual([active[0]!.spaceUri]);
  });

  it("forgets an unconfirmed deletion if the space comes back", async () => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "blip" });
    const space = await t.space();
    t.admin.deleted.add(space.spaceUri);
    await t.lifecycle.checkSpace(space);
    t.admin.deleted.delete(space.spaceUri);
    t.advance(CONFIRM_MS);
    expect((await t.lifecycle.checkSpace(await t.space())).outcome).toBe("ok");
    t.admin.deleted.add(space.spaceUri);
    t.advance(CONFIRM_MS);
    // The window restarts: one more report is not enough.
    expect((await t.lifecycle.checkSpace(await t.space())).outcome).toBe("deleted-unconfirmed");
  });

  it("flags SpaceNotFound without dropping anything", async () => {
    const t = await setup();
    const post = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "hidden?" });
    const space = await t.space();
    t.admin.notFound.add(space.spaceUri);
    t.advance(CONFIRM_MS * 10);
    expect((await t.lifecycle.checkSpace(space)).outcome).toBe("not-found");
    expect((await t.lifecycle.checkSpace(await t.space())).outcome).toBe("not-found");
    expect(await t.space()).toMatchObject({ status: "ACTIVE", lifecycleIssue: "not-found" });
    expect(await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({ deletedAt: null });
  });

  it("an operator can confirm a not-found space is gone: dry run, then drop", async () => {
    const t = await setup();
    const a = await t.asset();
    const post = await t.repo.createPost({
      creatorId: t.creator.id,
      visibility: "SUBSCRIBERS",
      text: "gone for real",
      media: [{ mediaAssetId: a.id, sortOrder: 0 }],
    });
    const space = await t.space();
    t.admin.notFound.add(space.spaceUri);

    expect(await t.lifecycle.confirmDeleted(space.spaceUri, { execute: false })).toEqual({
      spaceUri: space.spaceUri,
      now: "not-found",
      wouldDrop: { posts: 1, media: 1, keys: 2 },
    });
    expect(await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({ deletedAt: null });

    expect(await t.lifecycle.confirmDeleted(space.spaceUri, { execute: true })).toMatchObject({
      now: "dropped",
      dropped: { posts: 1, media: 1, keys: 2 },
    });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).not.toBeNull();
    expect(await t.space()).toMatchObject({ status: "DELETED" });
  });

  it("refuses to drop a space the PDS finds again", async () => {
    const t = await setup();
    const post = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "still here" });
    const space = await t.space();
    t.admin.notFound.add(space.spaceUri);
    await t.lifecycle.checkSpace(space);
    t.admin.notFound.delete(space.spaceUri);
    expect(await t.lifecycle.confirmDeleted(space.spaceUri, { execute: true })).toEqual({ spaceUri: space.spaceUri, now: "ok" });
    expect(await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).toMatchObject({ deletedAt: null });
    expect(await t.space()).toMatchObject({ status: "ACTIVE", lifecycleIssue: null });
  });

  it("changes nothing when the check itself fails", async () => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "x" });
    const space = await t.space();
    t.admin.deleted.add(space.spaceUri);
    await t.lifecycle.checkSpace(space);
    t.admin.failWith = new Error("PDS 502");
    t.advance(CONFIRM_MS);
    expect(await t.lifecycle.checkSpace(await t.space())).toMatchObject({ outcome: "error", error: "PDS 502" });
    expect(await t.space()).toMatchObject({ status: "ACTIVE", lifecycleIssue: "deleted" });
  });

  it.each([
    ["another managing app", { type: "managedspace", managingApp: "did:web:other.example#x" }, "policy-drift"],
    ["a published policy", { type: "managedspace", managingApp: MANAGING_APP, publishPolicy: true }, "policy-drift"],
    ["a memberspace policy", { type: "com.atproto.memberspace.policy" }, "policy-type"],
  ] as const)("flags %s, and an operator can restore our policy", async (_label, policy, issue) => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "x" });
    const space = await t.space();
    t.admin.policies.set(space.spaceUri, { ...policy });
    expect((await t.lifecycle.checkSpace(space)).outcome).toBe(issue);
    expect(await t.space()).toMatchObject({ status: "ACTIVE", lifecycleIssue: issue });

    // Dry run: reports, touches nothing.
    expect(await t.lifecycle.restorePolicy(space.spaceUri, { execute: false })).toEqual({
      spaceUri: space.spaceUri,
      before: issue,
      restored: false,
    });
    expect(t.admin.restoreCalls).toBe(0);

    expect(await t.lifecycle.restorePolicy(space.spaceUri, { execute: true })).toMatchObject({ before: issue, restored: true });
    expect(await t.space()).toMatchObject({ lifecycleIssue: null, lifecycleIssueSince: null });
  });

  it("restorePolicy leaves a healthy space alone", async () => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "x" });
    const space = await t.space();
    expect(await t.lifecycle.restorePolicy(space.spaceUri, { execute: true })).toMatchObject({ before: "ok", restored: false });
    expect(t.admin.restoreCalls).toBe(0);
  });

  it("lists orphaned spaces and deletes only the empty ones, only when asked", async () => {
    const t = await setup();
    await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "known" });
    const known = await t.space();
    // A space created on the PDS whose row insert failed, never written to…
    const { spaceUri: empty } = await t.store.createAudienceSpace(t.did, { managingApp: MANAGING_APP, skey: `3orph${Date.now()}` });
    // …and one somebody wrote to.
    const { spaceUri: used } = await t.store.createAudienceSpace(t.did, { managingApp: MANAGING_APP, skey: `3used${Date.now()}` });
    await t.store.putSpaceRecord(t.did, used, { collection: "fans.foryour.post", rkey: "3abc", record: { text: "" } });

    const found = await t.lifecycle.findOrphans([t.did]);
    expect(found.map((o) => [o.spaceUri, o.hasRepo]).sort()).toEqual([[empty, false], [used, true]].sort());
    expect(found.map((o) => o.spaceUri)).not.toContain(known.spaceUri);

    const dry = await t.lifecycle.deleteOrphans([t.did], { execute: false });
    expect(dry.every((o) => !o.deleted)).toBe(true);
    expect(t.admin.deleteCalls).toBe(0);

    const done = await t.lifecycle.deleteOrphans([t.did], { execute: true });
    expect(done.find((o) => o.spaceUri === empty)!.deleted).toBe(true);
    expect(done.find((o) => o.spaceUri === used)!.deleted).toBeUndefined();
    expect(t.admin.deleteCalls).toBe(1);
    expect(t.store.spaces.has(used)).toBe(true);
  });
});
