import { randomUUID } from "node:crypto";
import { getPrismaClient, type PrismaClient } from "@foryour-fans/database";
import {
  decryptText,
  encryptBytes,
  encryptText,
  generateContentKey,
  openKeyExport,
  openRecoveryKey,
  recoveryKeyIdentity,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { afterAll, describe, expect, it } from "vitest";
import { AtprotoSpacesContentRepository } from "./atprotoSpacesRepository.js";
import { FakePds } from "./fakePds.js";
import { FakeKeyVaultStore, FakePuller, FakeSpaceStore } from "./fakeSpaceStore.js";
import { CreatorKeyVault, KeyVaultNotSetUpError, vaultRkey } from "./keyVault.js";
import { SpacePostBodies } from "./spaceBodies.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";
import type { PostRecord } from "./types.js";

const prisma: PrismaClient = getPrismaClient();
const WRAP = "key-vault-test-wrap-secret";
const PASSPHRASE = "a long creator passphrase";
const createdDids: string[] = [];

async function setup() {
  const did = `did:plc:kv${randomUUID().replace(/-/g, "").slice(0, 20)}`;
  createdDids.push(did);
  const user = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
  const creator = await prisma.creator.create({ data: { userId: user.id, did } });
  const vaultStore = new FakeKeyVaultStore();
  const vault = new CreatorKeyVault(prisma, {
    store: vaultStore,
    unwrapKey: (w) => unwrapContentKey(w, WRAP),
    wrapKey: (k) => wrapContentKey(k, WRAP),
    scryptLogN: 15,
  });
  const store = new FakeSpaceStore();
  const repo = (withHook: boolean) =>
    new AtprotoSpacesContentRepository(prisma, {
      publishAtRecord: new FakePds().publish,
      deleteAtRecord: new FakePds().delete,
      readAtRecord: new FakePds().read,
      listAtRecords: new FakePds().list,
      crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (k) => wrapContentKey(k, WRAP) },
      config: { sourceApp: "foryour.fans", gatedContentEnabled: false },
      spaceStore: store,
      managingApp: "did:web:api.foryour.test#foryour_fans_spaces",
      isSpacesCreator: () => true,
      readMediaBytes: async () => new Uint8Array(),
      ...(withHook ? { onContentKeysChanged: (id: string) => vault.sync(id) } : {}),
    });
  const bodies = new SpacePostBodies(prisma, {
    unwrapKey: (w) => unwrapContentKey(w, WRAP),
    decryptText: (p, k) => decryptText(p as Parameters<typeof decryptText>[0], k),
  });
  const syncer = new AudienceSpaceSyncer(prisma, { puller: new FakePuller(store), graceMs: 0 });
  return { did, creator, vault, vaultStore, store, repo, bodies, syncer };
}

/** Opens every vault entry the way a creator would, offline, with the passphrase. */
async function openVault(vaultStore: FakeKeyVaultStore, did: string, passphrase = PASSPHRASE) {
  const v = vaultStore.vaults.get(did)!;
  const pair = await openRecoveryKey(v.recoveryKey!.sealedKey, passphrase);
  const keys = [];
  for (const record of v.keys.values()) keys.push(...(await openKeyExport(record.sealed, [recoveryKeyIdentity(pair)])).keys);
  return keys;
}

afterAll(async () => {
  for (const did of createdDids) {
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

describe("CreatorKeyVault", () => {
  it("sets up a vault holding every existing key, sealed; only the passphrase opens it", async () => {
    const t = await setup();
    await t.repo(false).createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "one" });
    await t.repo(false).createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "two" });
    await expect(t.vault.sync(t.creator.id)).rejects.toBeInstanceOf(KeyVaultNotSetUpError);

    expect(await t.vault.setUp(t.creator.id, PASSPHRASE)).toEqual({ written: 2, deleted: 0, total: 2, failed: 0 });
    expect(await t.vault.status(t.creator.id)).toMatchObject({ setUp: true, keys: 2, inVault: 2 });

    // What the host stores: sealed material only.
    const stored = JSON.stringify(t.vaultStore.vaults.get(t.did));
    expect(stored).not.toContain(PASSPHRASE);
    const ours = await prisma.contentKey.findMany({ where: { creatorId: t.creator.id } });
    for (const k of ours) expect(stored).not.toContain(unwrapContentKey(k.wrappedKey, WRAP).toString("base64"));

    // The creator, with only the vault and the passphrase, gets every key back.
    const opened = await openVault(t.vaultStore, t.did);
    expect(opened.map((k) => k.subjectUri).sort()).toEqual(ours.map((k) => k.subjectUri).sort());
    for (const k of opened) {
      const mine = ours.find((o) => o.subjectUri === k.subjectUri)!;
      expect(k.key).toBe(unwrapContentKey(mine.wrappedKey, WRAP).toString("base64"));
    }
    await expect(openVault(t.vaultStore, t.did, "the wrong passphrase")).rejects.toThrow(/wrong passphrase/);
  });

  it("copies a new post's key into the vault as it is published, and drops deleted ones on prune", async () => {
    const t = await setup();
    await t.vault.setUp(t.creator.id, PASSPHRASE);
    const repo = t.repo(true);
    const post = await repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "fresh" });
    const key = await prisma.contentKey.findUniqueOrThrow({ where: { postId: post.id } });
    expect(t.vaultStore.vaults.get(t.did)!.keys.has(vaultRkey(key.subjectUri))).toBe(true);
    expect(key.vaultRecipient).toBe((await prisma.creator.findUniqueOrThrow({ where: { id: t.creator.id } })).keyVaultPublicKey);

    // An edit re-keys the post; the new key follows.
    await repo.updatePost(post.id, t.creator.id, { text: "edited" });
    const edited = await prisma.contentKey.findUniqueOrThrow({ where: { postId: post.id } });
    expect(t.vaultStore.vaults.get(t.did)!.keys.has(vaultRkey(edited.subjectUri))).toBe(true);

    await repo.deletePost(post.id, t.creator.id);
    expect(await t.vault.sync(t.creator.id, { prune: true })).toMatchObject({ written: 0, deleted: 2 });
    expect(t.vaultStore.vaults.get(t.did)!.keys.size).toBe(0);
  });

  it("a failed vault write never fails the publish, and is caught up later", async () => {
    const t = await setup();
    await t.vault.setUp(t.creator.id, PASSPHRASE);
    t.vaultStore.failWith = new Error("PDS 502");
    const post = await t.repo(true).createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "still posted" });
    const key = await prisma.contentKey.findUniqueOrThrow({ where: { postId: post.id } });
    expect(key.vaultRecipient).toBeNull();

    t.vaultStore.failWith = null;
    expect(await t.vault.sync(t.creator.id)).toMatchObject({ written: 1, failed: 0 });
  });

  it("replacing the recovery key re-seals everything to the new one", async () => {
    const t = await setup();
    await t.repo(false).createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "x" });
    await t.vault.setUp(t.creator.id, PASSPHRASE);
    const old = await openRecoveryKey(t.vaultStore.vaults.get(t.did)!.recoveryKey!.sealedKey, PASSPHRASE);

    expect(await t.vault.setUp(t.creator.id, "a brand new passphrase")).toMatchObject({ written: 1 });
    const [record] = [...t.vaultStore.vaults.get(t.did)!.keys.values()];
    await expect(openKeyExport(record!.sealed, [recoveryKeyIdentity(old)])).rejects.toThrow();
    expect(await openVault(t.vaultStore, t.did, "a brand new passphrase")).toHaveLength(1);
  });

  it("refuses a short passphrase", async () => {
    const t = await setup();
    await expect(t.vault.setUp(t.creator.id, "short")).rejects.toThrow(/at least 12/);
    expect(t.vaultStore.vaults.size).toBe(0);
  });

  it("restores keys lost from our database, so a full sync can rebuild the posts", async () => {
    const t = await setup();
    await t.vault.setUp(t.creator.id, PASSPHRASE);
    const repo = t.repo(true);
    const kept = await repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "in the backup" });
    const lost = await repo.createPost({ creatorId: t.creator.id, visibility: "SUBSCRIBERS", text: "written after the backup" });
    await t.syncer.syncAll({ creatorDids: [t.did] });

    // Restoring an older backup: the later post and its key are gone from Postgres.
    const lostUri = (await prisma.post.findUniqueOrThrow({ where: { id: lost.id } })).sourceUri!;
    await prisma.contentKey.deleteMany({ where: { postId: lost.id } });
    await prisma.post.delete({ where: { id: lost.id } });
    await prisma.creator.update({ where: { id: t.creator.id }, data: { keyVaultPublicKey: null, keyVaultSetUpAt: null } });

    // Without the vault this post is unrecoverable (step 06d). With it:
    await expect(t.vault.restore(t.creator.id, "the wrong passphrase")).rejects.toThrow(/wrong passphrase/);
    expect(await prisma.contentKey.count({ where: { subjectUri: lostUri } })).toBe(0);

    expect(await t.vault.restore(t.creator.id, PASSPHRASE)).toEqual({ inVault: 2, restored: 1, present: 1, unreadable: 0, tierMissing: 0 });
    expect(await t.vault.status(t.creator.id)).toMatchObject({ setUp: true });

    const [synced] = await t.syncer.syncAll({ creatorDids: [t.did], full: true });
    expect(synced).toMatchObject({ ok: true, skipped: 0 });
    const rebuilt = await prisma.post.findUniqueOrThrow({ where: { sourceUri: lostUri } });
    const [revealed] = await t.bodies.reveal([rebuilt as unknown as PostRecord]);
    expect(revealed!.text).toBe("written after the backup");
    expect(kept.id).toBeTruthy();
  });

  it("does not restore a tier key whose tier is gone (that would widen access)", async () => {
    const t = await setup();
    const tier = await prisma.subscriptionTier.create({
      data: { creatorId: t.creator.id, name: "Gold", priceCents: 900, currency: "usd", atRkey: `t${randomUUID()}` },
    });
    await t.vault.setUp(t.creator.id, PASSPHRASE);
    const post = await t.repo(true).createPost({ creatorId: t.creator.id, visibility: "TIER", minimumTierId: tier.id, text: "gold" });
    await prisma.contentKey.deleteMany({ where: { postId: post.id } });
    await prisma.post.delete({ where: { id: post.id } });
    await prisma.audienceSpace.deleteMany({ where: { creatorId: t.creator.id } });
    await prisma.subscriptionTier.delete({ where: { id: tier.id } });

    expect(await t.vault.restore(t.creator.id, PASSPHRASE)).toMatchObject({ restored: 0, tierMissing: 1 });
  });
});
