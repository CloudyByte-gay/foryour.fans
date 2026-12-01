import { randomUUID } from "node:crypto";
import { getPrismaClient, type PrismaClient } from "@foryour-fans/database";
import { encryptBytes, encryptText, generateContentKey, wrapContentKey } from "@foryour-fans/media";
import { NSID } from "@foryour-fans/lexicons";
import { afterAll, describe, expect, it } from "vitest";
import { type SpaceRepoHead, type SpaceRepoPull, type SpaceRepoPuller } from "@foryour-fans/atproto";
import { AtprotoSpacesContentRepository } from "./atprotoSpacesRepository.js";
import { FakePds } from "./fakePds.js";
import { FakeSpaceStore } from "./fakeSpaceStore.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";
import type { ContentCrypto } from "./types.js";

const prisma: PrismaClient = getPrismaClient();
const GRACE_MS = 60_000;

const crypto: ContentCrypto = {
  generateContentKey,
  encryptText,
  wrapKey: (key) => wrapContentKey(key, "space-sync-test-wrap-secret"),
  encryptBytes,
};

/**
 * Serves the FakeSpaceStore's records the way `SpaceReader.pullRepo` would:
 * a snapshot without a head, otherwise the changes between the store and
 * the syncer's copy, which it reads through `lookup` (as the real one does
 * to verify each op).
 */
class FakePuller implements SpaceRepoPuller {
  readonly heads: Array<SpaceRepoHead | undefined> = [];
  fail: Error | null = null;
  empty = false;
  onPull: (() => Promise<void>) | null = null;
  private rev = 0;
  private readonly seen = new Map<string, Set<string>>();

  constructor(private readonly store: FakeSpaceStore) {}

  pull: SpaceRepoPuller["pull"] = async ({ spaceUri, repoDid, head, lookup }) => {
    this.heads.push(head);
    await this.onPull?.();
    if (this.fail) throw this.fail;
    if (this.empty) return { type: "empty" };

    const prefix = `${spaceUri}/${repoDid}/`;
    const current = new Map<string, { collection: string; rkey: string; cid: string; value: Record<string, unknown> }>();
    for (const [uri, value] of this.store.records) {
      if (!uri.startsWith(prefix)) continue;
      const [collection, rkey] = uri.slice(prefix.length).split("/") as [string, string];
      current.set(`${collection}/${rkey}`, { collection, rkey, cid: this.store.cids.get(uri)!, value });
    }
    const seen = this.seen.get(spaceUri) ?? new Set<string>();
    const keys = new Set([...seen, ...current.keys()]);
    this.seen.set(spaceUri, keys);
    this.rev++;
    const nextHead = { rev: `rev${this.rev}`, state: new Uint8Array([this.rev]) };
    if (!head) {
      return { type: "snapshot", head: nextHead, records: [...current.values()] } satisfies SpaceRepoPull;
    }
    const changes = [];
    for (const key of keys) {
      const [collection, rkey] = key.split("/") as [string, string];
      const prev = await lookup(collection, rkey);
      const cur = current.get(key);
      if ((cur?.cid ?? null) !== prev) {
        changes.push({ collection, rkey, cid: cur?.cid ?? null, prev, ...(cur ? { value: cur.value } : {}) });
      }
    }
    return { type: "changes", head: nextHead, changes };
  };
}

const createdDids: string[] = [];
const objectBytes = new Map<string, Uint8Array>();

async function makeCreator(): Promise<{ id: string; did: string }> {
  const did = `did:plc:sy${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  return { id: creator.id, did };
}

async function makeAsset(creatorId: string) {
  const storageKey = `sync-test/${randomUUID()}`;
  objectBytes.set(storageKey, new Uint8Array([1, 2, 3, 4]));
  return prisma.mediaAsset.create({
    data: { creatorId, storageKey, mimeType: "image/png", size: 4, status: "READY" },
  });
}

/** A creator, its spaces repository, and a syncer on a controllable clock. */
async function setup() {
  const creator = await makeCreator();
  const store = new FakeSpaceStore();
  const puller = new FakePuller(store);
  const clock = { now: new Date("2026-12-01T12:00:00Z") };
  const pds = new FakePds();
  const repo = new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: pds.publish,
    deleteAtRecord: pds.delete,
    readAtRecord: pds.read,
    listAtRecords: pds.list,
    crypto,
    config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
    spaceStore: store,
    managingApp: "did:web:api.foryour.test#foryour_fans_spaces",
    isSpacesCreator: () => true,
    readMediaBytes: async (key) => objectBytes.get(key)!,
  });
  const syncer = new AudienceSpaceSyncer(prisma, { puller, graceMs: GRACE_MS, now: () => clock.now });
  const later = (ms = GRACE_MS) => {
    clock.now = new Date(clock.now.getTime() + ms);
  };
  const sync = async (options?: { full?: boolean }) => {
    const [result, ...rest] = await syncer.syncAll({ creatorDids: [creator.did], ...options });
    expect(rest).toHaveLength(0);
    return result!;
  };
  return { creator, store, puller, repo, syncer, sync, later };
}

async function copiesOf(creatorId: string) {
  return prisma.spaceRecordCopy.findMany({
    where: { repoSync: { audienceSpace: { creatorId } } },
    orderBy: { collection: "asc" },
  });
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

describe("AudienceSpaceSyncer", () => {
  it("snapshots the creator's repo on the first pull, then syncs incrementally from the stored head", async () => {
    const { creator, repo, puller, sync } = await setup();
    const asset = await makeAsset(creator.id);
    const post = await repo.createPost({
      creatorId: creator.id,
      visibility: "SUBSCRIBERS",
      text: "hi",
      media: [{ mediaAssetId: asset.id, sortOrder: 0 }],
    });

    const first = await sync();
    expect(first).toMatchObject({ ok: true, pullType: "snapshot", applied: 2, pending: 0, skipped: 0 });
    expect(puller.heads[0]).toBeUndefined();

    const state = await prisma.spaceRepoSync.findFirstOrThrow({ where: { audienceSpace: { creatorId: creator.id } } });
    expect(state).toMatchObject({ repoDid: creator.did, rev: "rev1", lastPullType: "snapshot", consecutiveFailures: 0 });
    const copies = await copiesOf(creator.id);
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(copies.map((c) => [c.collection, c.uri, c.skipReason])).toEqual([
      [NSID.media, (await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } })).sourceUri, null],
      [NSID.post, row.sourceUri, null],
    ]);
    expect(copies.every((c) => c.appliedAt && c.pending === null)).toBe(true);

    const second = await sync();
    expect(second).toMatchObject({ ok: true, pullType: "changes", applied: 0, pending: 0 });
    expect(puller.heads[1]).toEqual({ rev: "rev1", state: new Uint8Array([1]) });
  });

  it("soft-deletes a post another client deleted from the space, once the grace period passes", async () => {
    const { creator, repo, store, sync, later } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await sync();
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id } });
    await store.deleteSpaceRecord(creator.did, space.spaceUri, { collection: NSID.post, rkey: row.sourceUri!.split("/").pop()! });

    expect(await sync()).toMatchObject({ ok: true, pending: 1, applied: 0 });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).toBeNull();

    later();
    expect(await sync()).toMatchObject({ ok: true, pending: 0, applied: 1 });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).not.toBeNull();
    expect(await prisma.contentKey.count({ where: { postId: post.id } })).toBe(0);
    expect(await copiesOf(creator.id)).toHaveLength(0);
  });

  it("leaves an edited post alone: the old record's deletion is moot once the row moved", async () => {
    const { creator, repo, sync, later } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "v1" });
    await sync();
    await repo.updatePost(post.id, creator.id, { text: "v2" });
    const moved = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });

    // New record: its row already exists, so it is confirmed at once. Old
    // record: a tombstone waiting out the grace period.
    expect(await sync()).toMatchObject({ applied: 1, pending: 1 });
    later();
    expect(await sync()).toMatchObject({ applied: 1, pending: 0 });

    const after = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(after.deletedAt).toBeNull();
    expect(after.sourceUri).toBe(moved.sourceUri);
    expect((await copiesOf(creator.id)).map((c) => c.uri)).toEqual([moved.sourceUri]);
  });

  it("waits out an in-flight publish, then skips a record whose key we don't hold", async () => {
    const { creator, repo, store, sync, later } = await setup();
    await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "makes the space" });
    await sync();
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id } });
    // A record written by another client: no row, no ContentKey.
    const { uri } = await store.putSpaceRecord(creator.did, space.spaceUri, {
      collection: NSID.post,
      rkey: "3outside222",
      record: { $type: NSID.post, text: "", createdAt: new Date().toISOString() },
    });

    expect(await sync()).toMatchObject({ pending: 1, skipped: 0 });
    later();
    expect(await sync()).toMatchObject({ pending: 0, skipped: 1 });
    const copy = await prisma.spaceRecordCopy.findUniqueOrThrow({ where: { uri } });
    expect(copy.skipReason).toBe("invalid-record");
    expect(await prisma.post.count({ where: { sourceUri: uri } })).toBe(0);
  });

  it("skips a well-formed record with no content key", async () => {
    const { creator, repo, store, sync, later } = await setup();
    await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "makes the space" });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id } });
    const rkey = "3outside333";
    const uri = `${space.spaceUri}/${creator.did}/${NSID.post}/${rkey}`;
    await store.putSpaceRecord(creator.did, space.spaceUri, {
      collection: NSID.post,
      rkey,
      record: { $type: NSID.post, text: "", encryptedBody: { keyRef: uri }, createdAt: new Date().toISOString() },
    });
    await sync();
    later();
    await sync();
    expect((await prisma.spaceRecordCopy.findUniqueOrThrow({ where: { uri } })).skipReason).toBe("no-content-key");
  });

  it("a full re-sync recreates a lost post row from its record when the key is still held", async () => {
    const { creator, repo, sync } = await setup();
    const asset = await makeAsset(creator.id);
    const post = await repo.createPost({
      creatorId: creator.id,
      visibility: "SUBSCRIBERS",
      text: "recover me",
      media: [{ mediaAssetId: asset.id, sortOrder: 0 }],
    });
    await sync();
    const original = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });

    // Lose the row but not the key (e.g. a partial restore).
    await prisma.contentKey.update({ where: { postId: post.id }, data: { postId: null } });
    await prisma.postMedia.deleteMany({ where: { postId: post.id } });
    await prisma.post.delete({ where: { id: post.id } });

    // An incremental pass sees no change, so nothing happens…
    expect(await sync()).toMatchObject({ applied: 0 });
    expect(await prisma.post.count({ where: { sourceUri: original.sourceUri } })).toBe(0);

    // …a full one re-applies every record.
    expect(await sync({ full: true })).toMatchObject({ ok: true, pullType: "snapshot", applied: 2, skipped: 0 });
    const rebuilt = await prisma.post.findUniqueOrThrow({
      where: { sourceUri: original.sourceUri! },
      include: { media: true, contentKey: true },
    });
    expect(rebuilt).toMatchObject({
      visibility: "SUBSCRIBERS",
      text: "",
      sourceCid: original.sourceCid,
      accessPolicyUri: original.accessPolicyUri,
      isAuthoritative: false,
      deletedAt: null,
    });
    expect(rebuilt.createdAt.toISOString()).toBe(original.createdAt.toISOString());
    expect(rebuilt.contentKey?.subjectUri).toBe(original.sourceUri);
    expect(rebuilt.media.map((m) => m.mediaAssetId)).toEqual([asset.id]);
  });

  it("clears a media asset's space pointers and key when its record is deleted", async () => {
    const { creator, repo, store, sync, later } = await setup();
    const asset = await makeAsset(creator.id);
    await repo.createPost({
      creatorId: creator.id,
      visibility: "SUBSCRIBERS",
      text: "pic",
      media: [{ mediaAssetId: asset.id, sortOrder: 0 }],
    });
    await sync();
    const published = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id } });
    await store.deleteSpaceRecord(creator.did, space.spaceUri, {
      collection: NSID.media,
      rkey: published.sourceUri!.split("/").pop()!,
    });

    await sync();
    later();
    await sync();
    const cleared = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } });
    expect(cleared).toMatchObject({ sourceUri: null, sourceCid: null, pdsBlobCid: null, encrypted: false });
    expect(await prisma.contentKey.count({ where: { subjectUri: published.sourceUri! } })).toBe(0);
  });

  it("follows a record's CID when another client rewrites it", async () => {
    const { creator, repo, store, sync } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await sync();
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    store.cids.set(row.sourceUri!, "bafyrewritten");

    expect(await sync()).toMatchObject({ applied: 1 });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).sourceCid).toBe("bafyrewritten");
  });

  it("changes nothing when a pull fails, and recovers on the next one", async () => {
    const { creator, repo, puller, sync, later } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await sync();

    puller.fail = new Error("PDS unreachable");
    later(10 * GRACE_MS);
    expect(await sync()).toMatchObject({ ok: false, error: "PDS unreachable" });
    expect(await sync()).toMatchObject({ ok: false });
    let state = await prisma.spaceRepoSync.findFirstOrThrow({ where: { audienceSpace: { creatorId: creator.id } } });
    expect(state).toMatchObject({ rev: "rev1", consecutiveFailures: 2, lastError: "PDS unreachable" });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).toBeNull();
    expect(await copiesOf(creator.id)).toHaveLength(1);

    puller.fail = null;
    expect(await sync()).toMatchObject({ ok: true, pullType: "changes" });
    state = await prisma.spaceRepoSync.findFirstOrThrow({ where: { id: state.id } });
    expect(state).toMatchObject({ consecutiveFailures: 0, lastError: null });
  });

  it("drops its copy of a repo the host reports empty, after the grace period", async () => {
    const { creator, repo, puller, sync, later } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await sync();

    puller.empty = true;
    expect(await sync()).toMatchObject({ ok: true, pullType: "empty", pending: 1 });
    const state = await prisma.spaceRepoSync.findFirstOrThrow({ where: { audienceSpace: { creatorId: creator.id } } });
    expect(state).toMatchObject({ rev: null, state: null, lastPullType: "empty" });
    later();
    await sync();
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).not.toBeNull();
  });

  it("gives up a pass when another syncer advanced the head first", async () => {
    const { creator, repo, store, puller, sync } = await setup();
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await sync();
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    store.cids.set(row.sourceUri!, "bafyrace");

    puller.onPull = async () => {
      await prisma.spaceRepoSync.updateMany({ where: { audienceSpace: { creatorId: creator.id } }, data: { rev: "other" } });
    };
    expect(await sync()).toMatchObject({ ok: false, error: expect.stringMatching(/Another sync advanced/) });
    expect((await copiesOf(creator.id))[0]!.cid).not.toBe("bafyrace");
  });

  it("syncs only ACTIVE spaces of the given creators", async () => {
    const a = await setup();
    const b = await setup();
    await a.repo.createPost({ creatorId: a.creator.id, visibility: "SUBSCRIBERS", text: "a" });
    await b.repo.createPost({ creatorId: b.creator.id, visibility: "SUBSCRIBERS", text: "b" });

    const results = await a.syncer.syncAll({ creatorDids: [a.creator.did] });
    expect(results.map((r) => r.repoDid)).toEqual([a.creator.did]);

    await prisma.audienceSpace.updateMany({ where: { creatorId: a.creator.id }, data: { status: "RETIRED" } });
    expect(await a.syncer.syncAll({ creatorDids: [a.creator.did] })).toEqual([]);
  });
});
