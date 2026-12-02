import { randomUUID } from "node:crypto";
import { getPrismaClient, Prisma, type PrismaClient } from "@foryour-fans/database";
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  generateContentKey,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { afterAll, describe, expect, it } from "vitest";
import { AtprotoSpacesContentRepository } from "./atprotoSpacesRepository.js";
import { FakePds } from "./fakePds.js";
import { FakeBlobReader, FakePuller, FakeSpaceStore } from "./fakeSpaceStore.js";
import { SpacePostBodies } from "./spaceBodies.js";
import type { PostRecord } from "./types.js";

/** reveal() reads only id, text and visibility; raw rows stand in for PostRecords here. */
const asRecords = (rows: ReadonlyArray<{ id: string; text: string; visibility: string }>) => rows as unknown as PostRecord[];
import { SpaceMediaRestorer } from "./spaceMediaRestore.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";

/**
 * Spaces step 06d rehearsal (docs/spaces-recovery-rehearsal.md): private
 * views rebuild from the space and our keys alone, with the legacy sources
 * (Postgres body cache, app object storage) gone.
 */
const prisma: PrismaClient = getPrismaClient();
const WRAP = "recovery-rehearsal-wrap-secret";
const createdDids: string[] = [];

async function setup() {
  const did = `did:plc:rr${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  const store = new FakeSpaceStore();
  const objects = new Map<string, Uint8Array>();
  const repo = new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: new FakePds().publish,
    deleteAtRecord: new FakePds().delete,
    readAtRecord: new FakePds().read,
    listAtRecords: new FakePds().list,
    crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (k) => wrapContentKey(k, WRAP) },
    config: { sourceApp: "foryour.fans", gatedContentEnabled: false },
    spaceStore: store,
    managingApp: "did:web:api.foryour.test#foryour_fans_spaces",
    isSpacesCreator: () => true,
    readMediaBytes: async (key) => objects.get(key)!,
  });
  const syncer = new AudienceSpaceSyncer(prisma, { puller: new FakePuller(store), graceMs: 0 });
  const bodies = new SpacePostBodies(prisma, {
    unwrapKey: (w) => unwrapContentKey(w, WRAP),
    decryptText: (p, k) => decryptText(p as Parameters<typeof decryptText>[0], k),
  });
  const restorer = new SpaceMediaRestorer(prisma, {
    puller: new FakePuller(store),
    blobReader: new FakeBlobReader(store),
    unwrapKey: (w) => unwrapContentKey(w, WRAP),
    decryptBytes: (p, k) => decryptBytes(p as Parameters<typeof decryptBytes>[0], k),
    readMediaBytes: async (key) => objects.get(key) ?? null,
    writeMediaBytes: async (key, bytes) => void objects.set(key, bytes),
  });
  const asset = async (bytes: Uint8Array) => {
    const storageKey = `rehearsal/${randomUUID()}`;
    objects.set(storageKey, bytes);
    return prisma.mediaAsset.create({
      data: { creatorId: creator.id, storageKey, mimeType: "image/png", size: bytes.length, status: "READY" },
    });
  };
  return { did, creator, store, objects, repo, syncer, bodies, restorer, asset };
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

describe("recovery rehearsal: rebuild without legacy sources", () => {
  it("bodies come back from the space after the body cache is wiped", async () => {
    const t = await setup();
    const posts = [];
    for (const text of ["first", "second", "third"]) {
      posts.push(await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text }));
    }
    await t.syncer.syncAll({ creatorDids: [t.did] });

    // Lose every legacy/served copy of the bodies in Postgres.
    await prisma.post.updateMany({ where: { creatorId: t.creator.id }, data: { spaceBodyCache: Prisma.DbNull } });
    const rows = await prisma.post.findMany({ where: { creatorId: t.creator.id }, orderBy: { createdAt: "asc" } });
    expect(rows.every((r) => r.text === "")).toBe(true);
    expect((await t.bodies.reveal(asRecords(rows))).every((r) => "bodyUnavailable" in r && r.bodyUnavailable)).toBe(true);

    // A full re-sync rebuilds them from the space.
    const [result] = await t.syncer.syncAll({ creatorDids: [t.did], full: true });
    expect(result).toMatchObject({ ok: true, pullType: "snapshot", skipped: 0 });
    const rebuilt = await prisma.post.findMany({ where: { creatorId: t.creator.id }, orderBy: { createdAt: "asc" } });
    expect((await t.bodies.reveal(asRecords(rebuilt))).map((r) => r.text).sort()).toEqual(["first", "second", "third"]);
  });

  it("media comes back into object storage from the space, byte for byte", async () => {
    const t = await setup();
    const originals = [new Uint8Array([1, 2, 3, 4]), new Uint8Array(2048).fill(7)];
    const assets = [];
    for (const bytes of originals) assets.push(await t.asset(bytes));
    await t.repo.createPost({
      creatorId: t.creator.id,
      visibility: "SUBSCRIBERS",
      text: "pics",
      media: assets.map((a, i) => ({ mediaAssetId: a.id, sortOrder: i })),
    });

    expect(await t.restorer.restore({ creatorDids: [t.did], execute: false })).toEqual([
      { did: t.did, assets: 2, outcomes: { present: 2 } },
    ]);

    // Object storage is lost.
    for (const a of assets) t.objects.delete(a.storageKey);

    const dry = await t.restorer.restore({ creatorDids: [t.did], execute: false });
    expect(dry[0]!.outcomes).toEqual({ "would-restore": 2 });
    expect(assets.every((a) => !t.objects.has(a.storageKey))).toBe(true);

    const done = await t.restorer.restore({ creatorDids: [t.did], execute: true });
    expect(done[0]!.outcomes).toEqual({ restored: 2 });
    assets.forEach((a, i) => expect(Buffer.from(t.objects.get(a.storageKey)!).equals(Buffer.from(originals[i]!))).toBe(true));

    // Idempotent.
    expect((await t.restorer.restore({ creatorDids: [t.did], execute: true }))[0]!.outcomes).toEqual({ present: 2 });
  });

  it("refuses to restore what doesn't verify, and says why", async () => {
    const t = await setup();
    const good = await t.asset(new Uint8Array([9, 9, 9]));
    const noKey = await t.asset(new Uint8Array([8, 8]));
    const corrupt = await t.asset(new Uint8Array([7, 7, 7, 7]));
    await t.repo.createPost({
      creatorId: t.creator.id,
      visibility: "SUBSCRIBERS",
      text: "mixed",
      media: [good, noKey, corrupt].map((a, i) => ({ mediaAssetId: a.id, sortOrder: i })),
    });
    for (const a of [good, noKey, corrupt]) t.objects.delete(a.storageKey);

    const noKeyRow = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: noKey.id } });
    await prisma.contentKey.delete({ where: { subjectUri: noKeyRow.sourceUri! } });
    const corruptRow = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: corrupt.id } });
    t.store.blobs.set(corruptRow.pdsBlobCid!, new Uint8Array([0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17]));

    const [r] = await t.restorer.restore({ creatorDids: [t.did], execute: true });
    expect(r!.outcomes).toEqual({ restored: 1, "no-key": 1, "decrypt-failed": 1 });
    expect(t.objects.has(good.storageKey)).toBe(true);
    expect(t.objects.has(noKey.storageKey)).toBe(false);
    expect(t.objects.has(corrupt.storageKey)).toBe(false);
  });
});
