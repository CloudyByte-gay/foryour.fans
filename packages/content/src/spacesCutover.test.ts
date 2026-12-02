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
import { FakeBlobReader, FakeKeyVaultStore, FakePuller, FakeSpaceStore } from "./fakeSpaceStore.js";
import { CreatorKeyVault } from "./keyVault.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";
import { SpacesMigrator, type MigrationCrypto } from "./spacesMigration.js";
import { isSpacesMigrationFenceError, spacesRoutingFor } from "./spacesRouting.js";
import { SpacePostBodies } from "./spaceBodies.js";
import type { PostRecord } from "./types.js";


const prisma: PrismaClient = getPrismaClient();
const WRAP = "spaces-cutover-test-wrap-secret";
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

const bodies = new SpacePostBodies(prisma, { unwrapKey: crypto.unwrapKey, decryptText: crypto.decryptText });
/** What an entitled viewer is served for a post. */
async function served(id: string) {
  const row = await prisma.post.findUniqueOrThrow({ where: { id } });
  const [p] = await bodies.reveal([{ id, text: row.text, visibility: row.visibility } as PostRecord]);
  return p as PostRecord & { bodyUnavailable?: true };
}

const createdDids: string[] = [];
const objects = new Map<string, Uint8Array>();

async function setup() {
  const did = `did:plc:co${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did, pdsUrl: "https://pds.example.test" } });
  const store = new FakeSpaceStore();
  const migrator = new SpacesMigrator(prisma, {
    spaceStore: store,
    puller: new FakePuller(store),
    blobReader: new FakeBlobReader(store),
    crypto,
    managingApp: MANAGING_APP,
    sourceApp: "foryour.fans",
    readMediaBytes: async (key) => {
      const bytes = objects.get(key);
      if (!bytes) throw new Error("NoSuchKey");
      return bytes;
    },
    isEligible: () => true,
    checkSession: async () => {},
    writeIntervalMs: 0,
  });
  // The API's routing: cohort (always, here) and the persisted state.
  const pds = new FakePds();
  const repo = new AtprotoSpacesContentRepository(prisma, {
    publishAtRecord: pds.publish,
    deleteAtRecord: pds.delete,
    readAtRecord: pds.read,
    listAtRecords: pds.list,
    crypto,
    config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
    spaceStore: store,
    managingApp: MANAGING_APP,
    isSpacesCreator: async (c) => (await spacesRoutingFor(prisma, c.id)) !== "private",
    readMediaBytes: async (key) => objects.get(key)!,
  });
  const job = () => randomUUID();
  const copy = async () => (await migrator.run({ creatorDids: [did], jobId: job() }))[0]!;
  const cutover = (dryRun = false) => migrator.cutover(did, { jobId: job(), dryRun });
  const rollback = (dryRun = false) => migrator.rollback(did, { jobId: job(), dryRun });
  const legacyPost = (text: string) => prisma.post.create({ data: { creatorId: creator.id, text, visibility: "SUBSCRIBERS" } });
  const asset = async (bytes: Uint8Array) => {
    const storageKey = `cutover-test/${randomUUID()}`;
    objects.set(storageKey, bytes);
    return prisma.mediaAsset.create({
      data: { creatorId: creator.id, storageKey, mimeType: "image/png", size: bytes.length, status: "READY" },
    });
  };
  const migration = () => prisma.spacesCreatorMigration.findUnique({ where: { creatorId: creator.id } });
  const row = (id: string) => prisma.post.findUniqueOrThrow({ where: { id } });
  return { did, creator, store, pds, migrator, repo, copy, cutover, rollback, legacyPost, asset, migration, row };
}

/** A creator with a text post and an image post, copied and verified. */
async function verifiedCreator() {
  const t = await setup();
  const text = await t.legacyPost("text body");
  const pic = await t.legacyPost("pic body");
  const bytes = new Uint8Array([7, 7, 7, 7]);
  const a = await t.asset(bytes);
  await prisma.postMedia.create({ data: { postId: pic.id, mediaAssetId: a.id, sortOrder: 0 } });
  expect(await t.copy()).toMatchObject({ state: "VERIFIED" });
  return { ...t, text, pic, a, bytes };
}

afterAll(async () => {
  for (const did of createdDids) {
    const creators = await prisma.creator.findMany({ where: { did } });
    await prisma.spacesMigrationSnapshot.deleteMany({ where: { migration: { creator: { did } } } });
    await prisma.spacesCreatorMigration.deleteMany({ where: { creator: { did } } });
    await prisma.spacesMigrationJournal.deleteMany({ where: { creatorId: { in: creators.map((c) => c.id) } } });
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

describe("fence", () => {
  it("refuses writes to a fenced creator's content in the database, except from the switch's own transaction", async () => {
    const t = await setup();
    const p = await t.legacyPost("x");
    await t.copy();
    await prisma.spacesCreatorMigration.update({ where: { creatorId: t.creator.id }, data: { state: "CUTTING_OVER" } });

    const write = prisma.post.update({ where: { id: p.id }, data: { text: "sneaky" } });
    const error = await write.catch((e: unknown) => e);
    expect(isSpacesMigrationFenceError(error)).toBe(true);
    await expect(t.legacyPost("new")).rejects.toSatisfy(isSpacesMigrationFenceError);
    expect((await t.row(p.id)).text).toBe("x");

    const journalBefore = await prisma.spacesMigrationJournal.count({ where: { creatorId: t.creator.id } });
    await prisma.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT set_config('foryour.spaces_migration_bypass', 'on', true)`;
      await tx.post.update({ where: { id: p.id }, data: { text: "by the job" } });
    });
    expect((await t.row(p.id)).text).toBe("by the job");
    expect(await prisma.spacesMigrationJournal.count({ where: { creatorId: t.creator.id } })).toBe(journalBefore);

    // Other creators are unaffected.
    const other = await setup();
    await expect(other.legacyPost("fine")).resolves.toBeTruthy();
  });

  it("routes new gated posts by persisted state", async () => {
    const t = await setup();
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("default");
    await t.legacyPost("x");
    await t.copy();
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("private");

    // Mid-migration, a new gated post stays private, where the next copy pass sees it.
    const during = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "during" });
    expect(await t.row(during.id)).toMatchObject({ isAuthoritative: true, text: "during", sourceUri: null });
    expect(await t.copy()).toMatchObject({ state: "VERIFIED", written: 1 });

    expect(await t.cutover()).toMatchObject({ outcome: "cut-over" });
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("spaces");
    const after = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "after" });
    expect((await t.row(after.id)).accessPolicyUri).toMatch(/^at:space\//);
  });
});

describe("cutover", () => {
  it("is refused unless VERIFIED, and its dry run changes nothing", async () => {
    const t = await setup();
    expect(await t.cutover()).toMatchObject({ outcome: "refused", reason: "state-legacy" });
    const p = await t.legacyPost("x");
    await t.copy();
    expect(await t.cutover(true)).toMatchObject({ outcome: "ready" });
    expect(await t.row(p.id)).toMatchObject({ isAuthoritative: true, text: "x" });
    expect((await t.migration())!.state).toBe("VERIFIED");
  });

  it("points rows at their copies with keys, keeps snapshots, and hands the spaces to the sync worker", async () => {
    const t = await verifiedCreator();
    const report = await t.cutover();
    expect(report).toMatchObject({ outcome: "cut-over", posts: 2, media: 1 });

    const textItem = await prisma.spacesMigrationItem.findFirstOrThrow({ where: { sourceId: t.text.id } });
    const row = await prisma.post.findUniqueOrThrow({ where: { id: t.text.id }, include: { contentKey: true } });
    expect(row).toMatchObject({ text: "", isAuthoritative: false, sourceUri: textItem.targetUri, sourceCid: textItem.targetCid });
    expect(row.accessPolicyUri).toMatch(/^at:space\//);
    expect(row.contentKey).toMatchObject({ subjectUri: textItem.targetUri, wrappedKey: textItem.wrappedKey, audience: "SUBSCRIBERS" });
    // The key decrypts the space copy to the original body.
    const record = t.store.records.get(textItem.targetUri!) as { encryptedBody: { algorithm: string; iv: string; ciphertext: string } };
    expect(crypto.decryptText(record.encryptedBody, crypto.unwrapKey(row.contentKey!.wrappedKey))).toBe("text body");

    const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: t.a.id } });
    expect(asset).toMatchObject({ encrypted: true });
    expect(await prisma.contentKey.count({ where: { subjectUri: asset.sourceUri!, subjectType: "media" } })).toBe(1);

    const snapshot = await prisma.spacesMigrationSnapshot.findUniqueOrThrow({ where: { postId: t.text.id } });
    expect(snapshot.fields).toMatchObject({ text: "text body", isAuthoritative: true, sourceUri: null });
    expect(await t.migration()).toMatchObject({ state: "SPACES_PRIMARY" });
    expect((await t.migration())!.cutoverAt).not.toBeNull();

    // Entitled viewers are served the body from the cached ciphertext.
    expect((await served(t.text.id)).text).toBe("text body");
    expect((await served(t.pic.id)).text).toBe("pic body");
    expect(JSON.stringify((await t.row(t.text.id)).spaceBodyCache)).not.toContain("text body");

    // The copy job leaves a cut-over creator alone.
    expect(await t.copy()).toMatchObject({ skipped: "state-spaces_primary" });
    // The sync worker now confirms the copies (rows exist), instead of holding them pending.
    const syncer = new AudienceSpaceSyncer(prisma, { puller: new FakePuller(t.store), graceMs: 0 });
    const results = await syncer.syncAll({ creatorDids: [t.did] });
    expect(results.reduce((n, r) => n + r.pending, 0)).toBe(0);
    expect(results.reduce((n, r) => n + r.applied, 0)).toBe(3);
  });

  it("aborts, lifting the fence and changing no rows, when the drain pass doesn't verify", async () => {
    const t = await verifiedCreator();
    const item = await prisma.spacesMigrationItem.findFirstOrThrow({ where: { sourceId: t.text.id } });
    t.store.failPut = true; // the copy is gone and can't be rewritten under the fence
    t.store.records.delete(item.targetUri!);

    const report = await t.cutover();
    expect(report).toMatchObject({ outcome: "aborted" });
    expect(report.reason).toMatch(/not-verified/);
    expect((await t.migration())!.state).toBe("COPYING");
    expect(await t.row(t.text.id)).toMatchObject({ text: "text body", isAuthoritative: true, sourceUri: null });
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(0);
    // Writes work again.
    await expect(t.legacyPost("after abort")).resolves.toBeTruthy();
  });
});

describe("rollback", () => {
  it("before cutover: removes the staged copies and forgets the migration", async () => {
    const t = await verifiedCreator();
    expect(await t.rollback(true)).toMatchObject({ outcome: "ready", stagedCopies: 3 });
    expect(t.store.records.size).toBe(3);

    expect(await t.rollback()).toMatchObject({ outcome: "rolled-back", stagedRemoved: 3 });
    expect(t.store.records.size).toBe(0);
    expect(await t.migration()).toBeNull();
    expect(await t.row(t.text.id)).toMatchObject({ text: "text body", isAuthoritative: true });
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("default");
  });

  it("after cutover: brings back migrated posts, edits, new posts and media; deleted posts stay deleted", async () => {
    const t = await verifiedCreator();
    const gone = await t.legacyPost("will be deleted after cutover");
    await t.copy();
    expect(await t.cutover()).toMatchObject({ outcome: "cut-over", posts: 3 });

    // Life after cutover, through the real write path.
    await t.repo.updatePost(t.text.id, t.creator.id, { text: "edited after cutover" });
    const fresh = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "posted after cutover" });
    await t.repo.deletePost(gone.id, t.creator.id);
    const freshUri = (await t.row(fresh.id)).sourceUri!;
    const editedUri = (await t.row(t.text.id)).sourceUri!;

    expect(await t.rollback(true)).toMatchObject({ outcome: "ready", postsRestored: 3, mediaRestored: 1 });
    const report = await t.rollback();
    expect(report).toMatchObject({ outcome: "rolled-back", postsRestored: 3, postsFromSnapshot: 0, mediaRestored: 1, orphansLeft: 0 });
    expect(report.changesSinceCutover).toBeGreaterThan(0);

    expect(await t.row(t.text.id)).toMatchObject({ text: "edited after cutover", isAuthoritative: true, sourceUri: null, accessPolicyUri: null });
    expect((await t.row(t.text.id)).spaceBodyCache).toBeNull();
    expect((await served(t.text.id)).text).toBe("edited after cutover");
    expect(await t.row(fresh.id)).toMatchObject({ text: "posted after cutover", isAuthoritative: true, sourceUri: null });
    expect(await t.row(t.pic.id)).toMatchObject({ text: "pic body", isAuthoritative: true });
    expect((await t.row(gone.id)).deletedAt).not.toBeNull();
    expect(await prisma.mediaAsset.findUniqueOrThrow({ where: { id: t.a.id } })).toMatchObject({ sourceUri: null, encrypted: false });
    expect(await prisma.contentKey.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await prisma.spacesMigrationSnapshot.count({ where: { migration: { creatorId: t.creator.id } } })).toBe(0);
    expect(await t.migration()).toMatchObject({ state: "COPYING", cutoverAt: null });
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("private");
    // Records of content created after cutover are removed from the spaces.
    expect(t.store.records.has(freshUri)).toBe(false);
    expect(t.store.records.has(editedUri)).toBe(false);

    // The copy job takes it from here: everything copied and verified again.
    expect(await t.copy()).toMatchObject({ state: "VERIFIED", unexpectedRecords: 0 });
  });

  it("falls back to the snapshot for a post unchanged since cutover whose copy can't be read", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    const row = await t.row(t.text.id);
    t.store.records.delete(row.sourceUri!);
    expect(await t.rollback()).toMatchObject({ outcome: "rolled-back", postsFromSnapshot: 1 });
    expect((await t.row(t.text.id)).text).toBe("text body");
  });

  it("refuses, changing nothing, when it would lose a change made after cutover", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    await t.repo.updatePost(t.text.id, t.creator.id, { text: "only in the space" });
    const row = await t.row(t.text.id);
    t.store.records.delete(row.sourceUri!); // and now nobody can read it

    const report = await t.rollback();
    expect(report).toMatchObject({ outcome: "refused", reason: "would-lose-or-misroute-content" });
    expect(report.problems).toEqual([{ kind: "post", id: t.text.id, problem: "record-missing" }]);
    expect(await t.migration()).toMatchObject({ state: "SPACES_PRIMARY" });
    expect(await t.row(t.text.id)).toMatchObject({ isAuthoritative: false, text: "" });
    await expect(t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "unfenced" })).resolves.toBeTruthy();
  });

  it("refuses when a media asset's plaintext is no longer in object storage", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    const asset = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: t.a.id } });
    objects.delete(asset.storageKey);
    const report = await t.rollback();
    expect(report).toMatchObject({ outcome: "refused", problems: [{ kind: "media", id: t.a.id, problem: "object-missing" }] });
    expect(await t.migration()).toMatchObject({ state: "SPACES_PRIMARY" });
  });

  it("refuses when a post's space no longer matches its audience", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    const tier = await prisma.subscriptionTier.create({
      data: { creatorId: t.creator.id, name: "Gold", priceCents: 900, currency: "usd", atRkey: `t${randomUUID()}` },
    });
    await prisma.post.update({ where: { id: t.text.id }, data: { visibility: "TIER", minimumTierId: tier.id } });
    const report = await t.rollback();
    expect(report.problems).toEqual([{ kind: "post", id: t.text.id, problem: "audience" }]);
    await prisma.post.update({ where: { id: t.text.id }, data: { visibility: "SUBSCRIBERS", minimumTierId: null } });
    await prisma.subscriptionTier.delete({ where: { id: tier.id } });
  });
});


describe("retirement (step 06f)", () => {
  const DAY = 24 * 60 * 60 * 1000;

  it("refuses inside the rollback window, without a current key vault, and before cutover", async () => {
    const t = await verifiedCreator();
    expect(await t.migrator.retire(t.did, { retentionMs: 0 })).toMatchObject({ outcome: "refused", reason: "state-verified" });
    await t.cutover();
    expect(await t.migrator.retire(t.did, { retentionMs: 7 * DAY })).toMatchObject({ outcome: "refused", reason: "inside-retention-window" });
    expect(await t.migrator.retire(t.did, { retentionMs: 0 })).toMatchObject({ outcome: "refused", reason: "no-key-vault" });
    expect(await prisma.spacesMigrationSnapshot.count({ where: { postId: t.text.id } })).toBe(1);
  });

  it("refuses while a snapshotted post isn't served from its space", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    await prisma.post.update({ where: { id: t.text.id }, data: { spaceBodyCache: Prisma.DbNull } });
    const report = await t.migrator.retire(t.did, { retentionMs: 0, requireKeyVault: false });
    expect(report).toMatchObject({ outcome: "refused", reason: "posts-not-served-from-space", problems: [{ postId: t.text.id, problem: "no-body-cache" }] });
  });

  it("with the vault current and the window passed: a dry run, then snapshots go, the creator stays on Spaces", async () => {
    const t = await verifiedCreator();
    await t.cutover();
    const vault = new CreatorKeyVault(prisma, { store: new FakeKeyVaultStore(), unwrapKey: crypto.unwrapKey, wrapKey: crypto.wrapKey, scryptLogN: 15 });
    await vault.setUp(t.creator.id, "a long creator passphrase");

    const dry = await t.migrator.retire(t.did, { retentionMs: 0 });
    expect(dry).toMatchObject({ outcome: "ready", snapshots: 2 });
    expect(await prisma.spacesMigrationSnapshot.count({ where: { postId: { in: [t.text.id, t.pic.id] } } })).toBe(2);

    expect(await t.migrator.retire(t.did, { retentionMs: 0, dryRun: false })).toMatchObject({ outcome: "retired", snapshots: 2 });
    expect(await prisma.spacesMigrationSnapshot.count({ where: { postId: { in: [t.text.id, t.pic.id] } } })).toBe(0);
    expect(await prisma.spacesMigrationJournal.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await t.migration()).toMatchObject({ state: "RETIRED" });

    // Still served from the space; new gated posts still go to the space.
    expect((await served(t.text.id)).text).toBe("text body");
    expect(await spacesRoutingFor(prisma, t.creator.id)).toBe("spaces");
    const fresh = await t.repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "after retirement" });
    expect((await t.row(fresh.id)).accessPolicyUri).toMatch(/^at:space\//);
    // Edits are no longer journaled, and rollback isn't offered.
    await t.repo.updatePost(fresh.id, t.creator.id, { text: "edited after retirement" });
    expect(await prisma.spacesMigrationJournal.count({ where: { creatorId: t.creator.id } })).toBe(0);
    expect(await t.rollback()).toMatchObject({ outcome: "refused", reason: "state-retired" });
  });
});
