import { randomUUID } from "node:crypto";
import { getPrismaClient, type PrismaClient } from "@foryour-fans/database";
import { decryptText, encryptText, generateContentKey, unwrapContentKey, wrapContentKey } from "@foryour-fans/media";
import { NSID } from "@foryour-fans/lexicons";
import { afterAll, describe, expect, it } from "vitest";
import {
  AtRecordPublishError,
  audienceSpaceUri,
  spaceRecordUri,
  type AudienceSpaceStore,
} from "@foryour-fans/atproto";
import { AtprotoSpacesContentRepository } from "./atprotoSpacesRepository.js";
import { FakePds } from "./fakePds.js";
import type { ContentCrypto } from "./types.js";

const prisma: PrismaClient = getPrismaClient();
const WRAP_SECRET = "spaces-repo-test-wrap-secret";
const MANAGING_APP = "did:web:api.foryour.test#foryour_fans_spaces";

const crypto: ContentCrypto = {
  generateContentKey,
  encryptText,
  wrapKey: (key) => wrapContentKey(key, WRAP_SECRET),
};

/** In-memory AudienceSpaceStore: spaces keyed by URI, records by record URI. */
class FakeSpaceStore implements AudienceSpaceStore {
  readonly spaces = new Map<string, { did: string; managingApp: string }>();
  readonly records = new Map<string, Record<string, unknown>>();
  createCalls = 0;
  failPut = false;

  createAudienceSpace = async (did: string, { managingApp, skey }: { managingApp: string; skey: string }) => {
    this.createCalls++;
    const spaceUri = audienceSpaceUri(did, skey);
    this.spaces.set(spaceUri, { did, managingApp });
    return { spaceUri };
  };

  putSpaceRecord = async (
    did: string,
    spaceUri: string,
    { collection, rkey, record }: { collection: string; rkey: string; record: Record<string, unknown> },
  ) => {
    if (this.failPut) throw new Error("PDS down");
    if (!this.spaces.has(spaceUri)) throw new Error(`no such space ${spaceUri}`);
    const uri = spaceRecordUri(spaceUri, did, collection, rkey);
    this.records.set(uri, record);
    return { uri, cid: `bafy${rkey}` };
  };

  deleteSpaceRecord = async (did: string, spaceUri: string, { collection, rkey }: { collection: string; rkey: string }) => {
    this.records.delete(spaceRecordUri(spaceUri, did, collection, rkey));
  };
}

const createdDids: string[] = [];

async function makeCreator(): Promise<{ id: string; did: string }> {
  const did = `did:plc:sp${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  return { id: creator.id, did };
}

async function makeTier(creator: { id: string; did: string }, sortOrder: number) {
  const rkey = `tier${randomUUID().slice(0, 8)}`;
  return prisma.subscriptionTier.create({
    data: {
      creatorId: creator.id,
      name: `T${sortOrder}`,
      priceCents: 500 * (sortOrder + 1),
      currency: "usd",
      sortOrder,
      atRkey: rkey,
      sourceUri: `at://${creator.did}/${NSID.tier}/${rkey}`,
    },
  });
}

function makeRepo(
  pds: FakePds,
  store: FakeSpaceStore,
  isSpacesCreator: (c: { did: string }) => boolean = () => true,
): AtprotoSpacesContentRepository {
  return new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: pds.publish,
    deleteAtRecord: pds.delete,
    readAtRecord: pds.read,
    listAtRecords: pds.list,
    crypto,
    config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
    spaceStore: store,
    managingApp: MANAGING_APP,
    isSpacesCreator,
  });
}

afterAll(async () => {
  for (const did of createdDids) {
    await prisma.contentKeyGrant.deleteMany({ where: { contentKey: { creator: { did } } } });
    await prisma.contentKey.deleteMany({ where: { creator: { did } } });
    await prisma.postMedia.deleteMany({ where: { post: { creator: { did } } } });
    await prisma.post.deleteMany({ where: { creator: { did } } });
    await prisma.audienceSpace.deleteMany({ where: { creator: { did } } });
    await prisma.subscriptionTier.deleteMany({ where: { creator: { did } } });
    await prisma.creator.deleteMany({ where: { did } });
    await prisma.user.deleteMany({ where: { did } });
  }
  await prisma.$disconnect();
});

describe("AtprotoSpacesContentRepository", () => {
  it("refuses to construct without gated content + crypto", () => {
    expect(
      () =>
        new AtprotoSpacesContentRepository(prisma, {
          publishAtRecord: new FakePds().publish,
          deleteAtRecord: new FakePds().delete,
          readAtRecord: new FakePds().read,
          listAtRecords: new FakePds().list,
          crypto: null,
          config: { sourceApp: "foryour.fans", gatedContentEnabled: false },
          spaceStore: new FakeSpaceStore(),
          managingApp: MANAGING_APP,
          isSpacesCreator: () => true,
        }),
    ).toThrow(/gatedContentEnabled/);
  });

  it("writes a gated post encrypted into the audience space and nothing into the public repo", async () => {
    const creator = await makeCreator();
    const pds = new FakePds();
    const store = new FakeSpaceStore();
    const repo = makeRepo(pds, store);

    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "for subscribers only" });

    // No public-repo writes at all: no post, no accessPolicy record.
    expect(pds.publishCalls).toHaveLength(0);

    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId: creator.id } });
    expect(space.audience).toBe("SUBSCRIBERS");
    expect(space.managingApp).toBe(MANAGING_APP);
    expect(store.spaces.get(space.spaceUri)).toEqual({ did: creator.did, managingApp: MANAGING_APP });

    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(row.text).toBe("");
    expect(row.isAuthoritative).toBe(false);
    expect(row.accessPolicyUri).toBe(space.spaceUri);
    expect(row.sourceUri).toBe(spaceRecordUri(space.spaceUri, creator.did, NSID.post, row.sourceUri!.split("/").pop()!));

    const record = store.records.get(row.sourceUri!)!;
    expect(record.text).toBe("");
    expect(record.visibility).toBe("subscribers");
    expect(record).not.toHaveProperty("accessPolicy");
    const body = record.encryptedBody as { keyRef: string; iv: string; ciphertext: string; algorithm: "AES-256-GCM" };
    expect(body.keyRef).toBe(row.sourceUri);
    expect(JSON.stringify(record)).not.toContain("for subscribers only");

    const key = await prisma.contentKey.findUniqueOrThrow({ where: { subjectUri: row.sourceUri! } });
    expect(key.accessPolicyUri).toBe(space.spaceUri);
    expect(key.audience).toBe("SUBSCRIBERS");
    const plain = decryptText(
      { algorithm: body.algorithm, iv: body.iv, ciphertext: body.ciphertext },
      unwrapContentKey(key.wrappedKey, WRAP_SECRET),
    );
    expect(plain).toBe("for subscribers only");
  });

  it("reuses one space per audience and keeps a separate space per minimum tier", async () => {
    const creator = await makeCreator();
    const low = await makeTier(creator, 0);
    const high = await makeTier(creator, 1);
    const store = new FakeSpaceStore();
    const repo = makeRepo(new FakePds(), store);

    await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "a" });
    await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "b" });
    await repo.createPost({ creatorId: creator.id, visibility: "TIER", minimumTierId: low.id, text: "c" });
    await repo.createPost({ creatorId: creator.id, visibility: "TIER", minimumTierId: high.id, text: "d" });
    await repo.createPost({ creatorId: creator.id, visibility: "TIER", minimumTierId: high.id, text: "e" });

    expect(store.createCalls).toBe(3);
    const spaces = await prisma.audienceSpace.findMany({ where: { creatorId: creator.id } });
    expect(spaces.map((s) => [s.audience, s.minimumTierId]).sort()).toEqual(
      [
        ["SUBSCRIBERS", null],
        ["TIER", low.id],
        ["TIER", high.id],
      ].sort(),
    );
  });

  it("a creator outside the cohort keeps the public-repo gated path", async () => {
    const creator = await makeCreator();
    const pds = new FakePds();
    const store = new FakeSpaceStore();
    const repo = makeRepo(pds, store, () => false);

    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "old path" });

    expect(store.createCalls).toBe(0);
    expect(pds.publishCalls.map((c) => c.collection).sort()).toEqual([NSID.accessPolicy, NSID.post].sort());
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(row.sourceUri).toMatch(new RegExp(`^at://${creator.did}/${NSID.post}/`));

    // And retracting it still goes through the public repo.
    await repo.deletePost(post.id, creator.id);
    expect(pds.all(creator.did)).toHaveLength(0);
  });

  it("does not create a space for a public post", async () => {
    const creator = await makeCreator();
    const pds = new FakePds();
    const store = new FakeSpaceStore();
    await makeRepo(pds, store).createPost({ creatorId: creator.id, visibility: "PUBLIC", text: "hi all" });
    expect(store.createCalls).toBe(0);
    expect(pds.publishCalls.map((c) => c.collection)).toContain(NSID.post);
  });

  it("deletes the space record when the post is deleted", async () => {
    const creator = await makeCreator();
    const store = new FakeSpaceStore();
    const repo = makeRepo(new FakePds(), store);
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "gone soon" });
    expect(store.records.size).toBe(1);

    await repo.deletePost(post.id, creator.id);

    expect(store.records.size).toBe(0);
    expect(await prisma.contentKey.count({ where: { postId: post.id } })).toBe(0);
    expect(await repo.getPost(post.id)).toBeNull();
  });

  it("moving a gated post to PUBLIC retracts it from the space and publishes publicly", async () => {
    const creator = await makeCreator();
    const pds = new FakePds();
    const store = new FakeSpaceStore();
    const repo = makeRepo(pds, store);
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "secret" });

    const updated = await repo.updatePost(post.id, creator.id, { visibility: "PUBLIC", minimumTierId: null, text: "now public" });

    expect(store.records.size).toBe(0);
    expect(updated.visibility).toBe("PUBLIC");
    expect(updated.foryourAtUri).toMatch(new RegExp(`^at://${creator.did}/${NSID.post}/`));
    expect(await prisma.contentKey.count({ where: { postId: post.id } })).toBe(0);
  });

  it("editing a gated post rewrites it in the space with a fresh key", async () => {
    const creator = await makeCreator();
    const store = new FakeSpaceStore();
    const repo = makeRepo(new FakePds(), store);
    const post = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "v1" });
    const before = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });

    await repo.updatePost(post.id, creator.id, { text: "v2" });

    const after = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    expect(after.sourceUri).not.toBe(before.sourceUri);
    expect(store.records.has(before.sourceUri!)).toBe(false);
    expect(store.records.has(after.sourceUri!)).toBe(true);
    expect(await prisma.contentKey.count({ where: { postId: post.id } })).toBe(1);
    expect(store.createCalls).toBe(1);
  });

  it("a failed space write leaves no post row and no content key", async () => {
    const creator = await makeCreator();
    const store = new FakeSpaceStore();
    store.failPut = true;
    const repo = makeRepo(new FakePds(), store);

    await expect(
      repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "never stored" }),
    ).rejects.toBeInstanceOf(AtRecordPublishError);

    expect(await prisma.post.count({ where: { creatorId: creator.id } })).toBe(0);
    expect(await prisma.contentKey.count({ where: { creatorId: creator.id } })).toBe(0);
  });
});
