import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { getPrismaClient, PrismaClient } from "@foryour-fans/database";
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
import { SpacePostBodies } from "./spaceBodies.js";
import type { PostRecord } from "./types.js";

/** reveal() reads only id, text and visibility; raw rows stand in for PostRecords here. */
const asRecords = (rows: ReadonlyArray<{ id: string; text: string; visibility: string }>) => rows as unknown as PostRecord[];
import { SpaceMediaRestorer } from "./spaceMediaRestore.js";
import { AudienceSpaceSyncer } from "./spaceSync.js";

/**
 * Spaces step 06d: backup restore rehearsal with keys
 * (docs/spaces-recovery-rehearsal.md). Opt-in, because it shells out to
 * pg_dump/pg_restore inside the Postgres container:
 *
 *   SPACES_RESTORE_REHEARSAL_PG_CONTAINER=foryour-fans-postgres-1 \
 *     pnpm --filter @foryour-fans/content exec vitest run src/backupRestore.rehearsal.test.ts
 *
 * It dumps the database, writes one more post, restores the dump into a
 * throwaway database and checks what a restored instance can and can't serve.
 */
const CONTAINER = process.env.SPACES_RESTORE_REHEARSAL_PG_CONTAINER;
const WRAP = "backup-restore-rehearsal-wrap-secret";

function pg(...args: string[]): string {
  return execFileSync("docker", ["exec", CONTAINER!, ...args], { encoding: "utf8" });
}

describe.skipIf(!CONTAINER)("recovery rehearsal: backup restore with keys", () => {
  const prisma = getPrismaClient();
  const url = new URL(process.env.DATABASE_URL!);
  const user = decodeURIComponent(url.username);
  const sourceDb = url.pathname.slice(1).split("?")[0]!;
  const restoreDb = `foryour_fans_restore_${randomUUID().replace(/-/g, "").slice(0, 8)}`;
  const dumpPath = `/tmp/${restoreDb}.dump`;
  let restored: PrismaClient | undefined;
  const did = `did:plc:br${randomUUID().replace(/-/g, "").slice(0, 20)}`;

  afterAll(async () => {
    await restored?.$disconnect();
    try {
      pg("dropdb", "-U", user, "--if-exists", restoreDb);
      pg("rm", "-f", dumpPath);
    } catch {
      // best effort
    }
    await prisma.contentKey.deleteMany({ where: { creator: { did } } });
    await prisma.postMedia.deleteMany({ where: { post: { creator: { did } } } });
    await prisma.post.deleteMany({ where: { creator: { did } } });
    await prisma.audienceSpace.deleteMany({ where: { creator: { did } } });
    await prisma.mediaAsset.deleteMany({ where: { creator: { did } } });
    await prisma.creator.deleteMany({ where: { did } });
    await prisma.user.deleteMany({ where: { did } });
    await prisma.$disconnect();
  });

  it("a restored database serves pre-backup content with the wrap secret; later posts need the key vault", async () => {
    const u = await prisma.user.create({ data: { did, handle: `${randomUUID().slice(0, 8)}.test` } });
    const creator = await prisma.creator.create({ data: { userId: u.id, did } });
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
    const image = new Uint8Array(4096).map((_, i) => i % 251);
    const storageKey = `restore-rehearsal/${randomUUID()}`;
    objects.set(storageKey, image);
    const asset = await prisma.mediaAsset.create({
      data: { creatorId: creator.id, storageKey, mimeType: "image/png", size: image.length, status: "READY" },
    });
    const before = [
      await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "before backup 1" }),
      await repo.createPost({
        creatorId: creator.id,
        visibility: "SUBSCRIBERS",
        text: "before backup 2",
        media: [{ mediaAssetId: asset.id, sortOrder: 0 }],
      }),
    ];
    await new AudienceSpaceSyncer(prisma, { puller: new FakePuller(store), graceMs: 0 }).syncAll({ creatorDids: [did] });

    // Backup (custom format), then a write the backup doesn't have.
    pg("pg_dump", "-U", user, "-Fc", "-f", dumpPath, sourceDb);
    const after = await repo.createPost({ creatorId: creator.id, visibility: "SUBSCRIBERS", text: "after backup" });

    // Restore into a fresh database, as a rebuilt instance would.
    pg("createdb", "-U", user, restoreDb);
    pg("pg_restore", "-U", user, "--no-owner", "-d", restoreDb, dumpPath);
    const restoredUrl = new URL(url);
    restoredUrl.pathname = `/${restoreDb}`;
    restored = new PrismaClient({ datasources: { db: { url: restoredUrl.toString() } } });
    const db = restored;

    // With the escrowed wrap secret: pre-backup bodies decrypt.
    const rows = await db.post.findMany({ where: { creatorId: creator.id }, orderBy: { createdAt: "asc" } });
    expect(rows.map((r) => r.id)).toEqual(before.map((p) => p.id));
    const bodies = (secret: string) =>
      new SpacePostBodies(db, {
        unwrapKey: (w) => unwrapContentKey(w, secret),
        decryptText: (p, k) => decryptText(p as Parameters<typeof decryptText>[0], k),
      });
    expect((await bodies(WRAP).reveal(asRecords(rows))).map((r) => r.text)).toEqual(["before backup 1", "before backup 2"]);

    // Without it, nothing does: the dump alone is not enough.
    const wrong = await bodies("some-other-secret-value").reveal(asRecords(rows));
    expect(wrong.every((r) => "bodyUnavailable" in r && r.bodyUnavailable)).toBe(true);

    // Media: object storage restored empty; the space + restored keys refill it.
    const restorer = new SpaceMediaRestorer(db, {
      puller: new FakePuller(store),
      blobReader: new FakeBlobReader(store),
      unwrapKey: (w) => unwrapContentKey(w, WRAP),
      decryptBytes: (p, k) => decryptBytes(p as Parameters<typeof decryptBytes>[0], k),
      readMediaBytes: async () => null,
      writeMediaBytes: async (key, bytes) => void objects.set(key, bytes),
    });
    objects.delete(storageKey);
    expect((await restorer.restore({ creatorDids: [did], execute: true }))[0]!.outcomes).toEqual({ restored: 1 });
    expect(Buffer.from(objects.get(storageKey)!).equals(Buffer.from(image))).toBe(true);

    // The post written after the backup is in the space, but its key was
    // only ever in Postgres: a full re-sync finds the record and must skip it.
    const [sync] = await new AudienceSpaceSyncer(db, { puller: new FakePuller(store), graceMs: 0 }).syncAll({
      creatorDids: [did],
      full: true,
    });
    expect(sync).toMatchObject({ ok: true, skipped: 1 });
    expect(await db.post.count({ where: { id: after.id } })).toBe(0);
    const copy = await db.spaceRecordCopy.findFirstOrThrow({
      where: { repoSync: { audienceSpace: { creatorId: creator.id } }, skipReason: { not: null } },
    });
    expect(copy.skipReason).toBe("no-content-key");

    // With a key vault (docs/creator-key-recovery.md) the same post comes back:
    // the creator's account kept a sealed copy of its key. The vault is filled
    // on the live database (where the key exists), then restored into the
    // restored one with the creator's passphrase.
    const vaultStore = new FakeKeyVaultStore();
    const vaultDeps = {
      store: vaultStore,
      unwrapKey: (w: string) => unwrapContentKey(w, WRAP),
      wrapKey: (k: Buffer) => wrapContentKey(k, WRAP),
      scryptLogN: 15,
    };
    await new CreatorKeyVault(prisma, vaultDeps).setUp(creator.id, "rehearsal vault passphrase");
    const restoredVault = new CreatorKeyVault(db, vaultDeps);
    expect(await restoredVault.restore(creator.id, "rehearsal vault passphrase")).toMatchObject({ restored: 1, present: 3 });
    const [resync] = await new AudienceSpaceSyncer(db, { puller: new FakePuller(store), graceMs: 0 }).syncAll({ creatorDids: [did], full: true });
    expect(resync).toMatchObject({ ok: true, skipped: 0 });
    const recovered = await db.post.findFirstOrThrow({ where: { creatorId: creator.id, sourceUri: { not: null }, id: { notIn: before.map((p) => p.id) } } });
    expect((await bodies(WRAP).reveal(asRecords([recovered])))[0]!.text).toBe("after backup");
  });
});
