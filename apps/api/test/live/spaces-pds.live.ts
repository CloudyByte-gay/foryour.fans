/**
 * Spaces live check (step 02 evidence; docs/spaces-implementation.md).
 *
 * Runs our real `buildApp` + `GET /xrpc/com.atproto.managedspace.checkAccess`
 * against a real `@atproto/pds@0.6.1` (via `@atproto/dev-env`, with an
 * in-process PLC). Synthetic accounts only; nothing leaves the machine except
 * the DNS lookup of `*.localtest.me` (a public name for 127.0.0.1, needed
 * because the PDS refuses loopback hostnames and plain http for client
 * metadata and service endpoints).
 *
 * Opt-in: `pnpm --filter @foryour-fans/api test:spaces-live`. Needs Postgres
 * and Redis like the rest of the API suite, plus `openssl` on PATH.
 */
import { readFileSync } from "node:fs";
import https from "node:https";
import type { AddressInfo } from "node:net";
import { join } from "node:path";
import { Secp256k1Keypair } from "@atproto/crypto";
import { TestNetworkNoAppView } from "@atproto/dev-env";
import { l } from "@atproto/lex";
import { SpaceRef } from "@atproto/syntax";
import { PasswordSession } from "@atproto/lex-password-session";
import {
  SpaceClient,
  SpaceReader,
  clientAttestationProviderFor,
  delegationTokenProviderFor,
  managedspace,
} from "@atproto/lex-space";
import { createDidResolver } from "@atproto-labs/did-resolver";
import * as plc from "@did-plc/lib";
import {
  AUDIENCE_SPACE_TYPE,
  createLexAudienceSpaceAdmin,
  createLexAudienceSpaceStore,
  createLexKeyVaultStore,
  createLexSpaceBlobReader,
  createLexSpaceRepoPuller,
  createSigningKeyResolver,
  nextTid,
  parseSpaceRef,
} from "@foryour-fans/atproto";
import {
  AtprotoSpacesContentRepository,
  AudienceSpaceSyncer,
  CreatorKeyVault,
  LikeService,
  PrivateContentRepository,
  SpaceLifecycle,
  SpaceMediaRestorer,
  SpacesMigrator,
  spacesRoutingFor,
} from "@foryour-fans/content";
import { atLexicons } from "@foryour-fans/lexicons";
import {
  decryptBytes,
  decryptText,
  encryptBytes,
  encryptText,
  FakeObjectStorage,
  fixedResultMediaProcessor,
  generateContentKey,
  unwrapContentKey,
  wrapContentKey,
} from "@foryour-fans/media";
import { PassthroughContentClassifier } from "@foryour-fans/moderation";
import { FakePaymentProvider, FakePayoutProvider } from "@foryour-fans/subscriptions";
import type { FastifyInstance } from "fastify";
import * as jose from "jose";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../../src/app.js";
import { createFakeOAuthClient, fakeDeleteAtRecord, fakeFetchProfile, fakePublishAtRecord, fakeReadAtRecord } from "../fakes.js";
import { cleanupUser, prisma, redis } from "../helpers.js";
import { testEnv } from "../testEnv.js";
import { LIVE_HOST as HOST } from "./globalSetup.js";
const SERVICE_ID = "foryour_fans_spaces";

// A stand-in record type for the step 02 checks. The step 03 block below
// uses the real fans.foryour.audience Lexicon.
const spacePost = l.record("tid", "fans.foryour.spacePost", l.object({ ciphertext: l.string() }));
const audience = l.space("tid", AUDIENCE_SPACE_TYPE, [spacePost]);

let net: TestNetworkNoAppView;
let api: FastifyInstance;
let proxy: https.Server;
let certDir: string;
let managingApp: string;
let clientId: string;
let attestationSigner: { createJwt: (header: object, payload: object) => Promise<string> };
let creatorDid: string;
let fanDid: string;
let otherFanDid: string;
let creatorSession: PasswordSession;
const LIVE_WRAP_SECRET = "live-wrap-secret";
/** App object storage, shared by every block (one deployment). */
const liveStorage = new FakeObjectStorage();
let fanSession: PasswordSession;
let otherFanSession: PasswordSession;
let spaceUri: string;
let tierId: string;
const checkAccessCalls: Array<{ status: number; query: string }> = [];

async function makeServiceDid(plcUrl: string, endpoint: string): Promise<string> {
  const key = await Secp256k1Keypair.create();
  const op = await plc.signOperation(
    {
      type: "plc_operation",
      verificationMethods: { atproto: key.did() },
      rotationKeys: [key.did()],
      alsoKnownAs: [],
      services: { [SERVICE_ID]: { type: "ForyourFansSpaces", endpoint } },
      prev: null,
    },
    key,
  );
  const did = await plc.didForCreateOp(op);
  await new plc.Client(plcUrl).sendOperation(did, op);
  return did;
}

/** HTTPS front for the Fastify app (the PDS only calls https endpoints), plus our client metadata. */
async function startProxy(): Promise<number> {
  certDir = process.env.FYF_LIVE_CERT_DIR ?? "";
  if (!certDir || !process.env.NODE_EXTRA_CA_CERTS) {
    throw new Error("Run via `pnpm test:spaces-live` (globalSetup provides the TLS cert).");
  }
  const { publicKey, privateKey } = await jose.generateKeyPair("ES256", { extractable: true });
  const jwk = { ...(await jose.exportJWK(publicKey)), kid: "k1", alg: "ES256", use: "sig" };
  attestationSigner = {
    createJwt: (header, payload) =>
      new jose.SignJWT(payload as jose.JWTPayload).setProtectedHeader({ ...(header as object), alg: "ES256", kid: "k1" }).sign(privateKey),
  };

  proxy = https.createServer(
    { key: readFileSync(join(certDir, "key.pem")), cert: readFileSync(join(certDir, "cert.pem")) },
    async (req, res) => {
      const url = req.url ?? "/";
      if (url === "/client-metadata.json") {
        res.setHeader("content-type", "application/json");
        res.end(
          JSON.stringify({
            client_id: clientId,
            client_name: "foryour.fans (live test)",
            redirect_uris: [`https://${HOST}:${port()}/cb`],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            scope: "atproto",
            token_endpoint_auth_method: "private_key_jwt",
            token_endpoint_auth_signing_alg: "ES256",
            jwks: { keys: [jwk] },
            dpop_bound_access_tokens: true,
            application_type: "web",
          }),
        );
        return;
      }
      const response = await api.inject({
        method: req.method as "GET",
        url,
        headers: { authorization: req.headers.authorization ?? "" },
      });
      if (url.startsWith("/xrpc/com.atproto.managedspace.checkAccess")) {
        checkAccessCalls.push({ status: response.statusCode, query: url.split("?")[1] ?? "" });
      }
      res.statusCode = response.statusCode;
      res.setHeader("content-type", response.headers["content-type"] ?? "application/json");
      res.end(response.body);
    },
  );
  await new Promise<void>((resolve) => proxy.listen(0, resolve));
  return (proxy.address() as AddressInfo).port;
}
const port = () => (proxy.address() as AddressInfo).port;

function reader(session: PasswordSession, options: { attest: boolean }) {
  return SpaceReader.openSpace(audience, SpaceRef.parse(spaceUri), {
    didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
    delegationTokenProvider: delegationTokenProviderFor(session),
    clientAttestationProvider: options.attest ? clientAttestationProviderFor(clientId, attestationSigner) : undefined,
  });
}

async function readerOutcome(session: PasswordSession, options: { attest: boolean }): Promise<string> {
  try {
    const records: unknown[] = [];
    for await (const record of reader(session, options).allRecords()) records.push(record);
    return `allowed:${records.length}`;
  } catch (error) {
    return `denied:${(error as { error?: string }).error ?? (error as Error).message}`;
  }
}

/** Seed our DB to mirror the PDS accounts: creator, tier, fans, subscription. */
async function seedForyourFans(): Promise<void> {
  const creatorUser = await prisma.user.create({ data: { did: creatorDid, handle: `live-creator-${Date.now()}.test` } });
  const creator = await prisma.creator.create({ data: { userId: creatorUser.id, did: creatorDid } });
  tierId = (
    await prisma.subscriptionTier.create({
      data: { creatorId: creator.id, name: "Members", priceCents: 500, currency: "usd", sortOrder: 1, atRkey: `live-${Date.now()}` },
    })
  ).id;
  const fan = await prisma.user.create({ data: { did: fanDid, handle: `live-fan-${Date.now()}.test` } });
  await prisma.user.create({ data: { did: otherFanDid, handle: `live-carol-${Date.now()}.test` } });
  await prisma.subscription.create({
    data: {
      subscriberUserId: fan.id,
      creatorId: creator.id,
      tierId,
      status: "ACTIVE",
      provider: "fake",
      providerSubscriptionId: `live-${Date.now()}`,
      priceCentsAtSubscription: 500,
      currencyAtSubscription: "usd",
      currentPeriodEnd: new Date(Date.now() + 30 * 86400_000),
    },
  });
  const ref = parseSpaceRef(spaceUri)!;
  await prisma.audienceSpace.create({
    data: {
      creatorId: creator.id,
      authorityDid: creatorDid,
      spaceType: ref.spaceType,
      skey: ref.skey,
      spaceUri: ref.uri,
      audience: "SUBSCRIBERS",
      managingApp,
    },
  });
}

beforeAll(async () => {
  net = await TestNetworkNoAppView.create({ dbPostgresSchema: "fyf_spaces_live" });
  const proxyPort = await startProxy();
  clientId = `https://${HOST}:${proxyPort}/client-metadata.json`;
  managingApp = `${await makeServiceDid(net.plc.url, `https://${HOST}:${proxyPort}`)}#${SERVICE_ID}`;

  const sc = net.getSeedClient();
  await sc.createAccount("creator", { handle: "creator.test", email: "c@test.com", password: "creator-pass" });
  await sc.createAccount("fan", { handle: "fan.test", email: "f@test.com", password: "fan-pass" });
  await sc.createAccount("carol", { handle: "carol.test", email: "o@test.com", password: "carol-pass" });
  creatorDid = sc.dids.creator!;
  fanDid = sc.dids.fan!;
  otherFanDid = sc.dids.carol!;
  const login = (identifier: string, password: string) => PasswordSession.login({ service: net.pds.url, identifier, password });
  creatorSession = await login("creator.test", "creator-pass");
  fanSession = await login("fan.test", "fan-pass");
  otherFanSession = await login("carol.test", "carol-pass");

  api = buildApp({
    env: testEnv({
      ATPROTO_SPACES_ENABLED: "true",
      ATPROTO_SPACES_MANAGING_APP: managingApp,
      ATPROTO_SPACES_ALLOWED_CLIENT_IDS: clientId,
      ATPROTO_SPACES_CREATOR_DIDS: creatorDid,
    }),
    checkDatabaseConnection: async () => {},
    redis,
    prisma,
    oauthClient: createFakeOAuthClient(),
    fetchProfile: fakeFetchProfile({ did: "did:plc:unused", handle: "unused.test" }),
    publishAtRecord: fakePublishAtRecord().publish,
    deleteAtRecord: fakeDeleteAtRecord().del,
    paymentProvider: new FakePaymentProvider(),
    payoutProvider: new FakePayoutProvider(),
    contentRepository: new PrivateContentRepository(prisma, fakePublishAtRecord().publish, fakeDeleteAtRecord().del),
    likeService: new LikeService(prisma, {
      publishAtRecord: fakePublishAtRecord().publish,
      deleteAtRecord: fakeDeleteAtRecord().del,
      readAtRecord: fakeReadAtRecord,
      atEnabled: false,
    }),
    objectStorage: new FakeObjectStorage(),
    mediaProcessor: fixedResultMediaProcessor("ready"),
    classifier: new PassthroughContentClassifier(),
    // The real resolver, pointed at the local PLC.
    resolveSpaceSigningKey: createSigningKeyResolver({ plcUrl: net.plc.url }),
  });
  await api.ready();

  const space = await SpaceClient.createSpace(creatorSession, audience, {
    policy: managedspace.policy.$build({ managingApp: managingApp as `did:${string}:${string}#${string}` }),
  });
  spaceUri = String(space.uri);
  await space.create(spacePost.$build({ ciphertext: "opaque-test-ciphertext" }));
  await seedForyourFans();
}, 120_000);

afterAll(async () => {
  await api?.close();
  proxy?.close();
  await net?.close();
  for (const did of [creatorDid, fanDid, otherFanDid].filter(Boolean)) await cleanupUser(did);
  await prisma.$disconnect();
});

describe("Spaces live: real PDS 0.6.1 ↔ our checkAccess", () => {
  it("creator writes need no managing-app call (authority short-circuit)", () => {
    expect(checkAccessCalls).toEqual([]);
  });

  it("admits an active subscriber syncing through our attested client", async () => {
    expect(await readerOutcome(fanSession, { attest: true })).toBe("allowed:1");
    const last = new URLSearchParams(checkAccessCalls.at(-1)!.query);
    expect(checkAccessCalls.at(-1)!.status).toBe(200);
    expect(last.get("repo")).toBe(fanDid);
    expect(last.get("clientId")).toBe(clientId);
  });

  it("denies the same subscriber through an unattested client", async () => {
    expect(await readerOutcome(fanSession, { attest: false })).toBe("denied:SpaceNotFound");
    expect(new URLSearchParams(checkAccessCalls.at(-1)!.query).get("clientId")).toBeNull();
  });

  it("denies a non-subscriber even through our client", async () => {
    expect(await readerOutcome(otherFanSession, { attest: true })).toBe("denied:SpaceNotFound");
  });

  it("revokes at the next credential mint after cancellation", async () => {
    await prisma.subscription.updateMany({ where: { tierId }, data: { status: "CANCELED" } });
    expect(await readerOutcome(fanSession, { attest: true })).toBe("denied:SpaceNotFound");
  });

  it("every PDS call carried service auth our verifier accepted", () => {
    expect(checkAccessCalls.length).toBeGreaterThanOrEqual(4);
    expect(checkAccessCalls.every((call) => call.status === 200)).toBe(true);
  });

  it("keeps space records off public repo endpoints", async () => {
    const res = await fetch(`${net.pds.url}/xrpc/com.atproto.repo.listRecords?repo=${creatorDid}&collection=fans.foryour.spacePost`);
    expect(await res.json()).toEqual({ records: [] });
  });
});

describe("Spaces live: AtprotoSpacesContentRepository through the real space store", () => {
  const WRAP_SECRET = LIVE_WRAP_SECRET;
  let repo: AtprotoSpacesContentRepository;
  let creatorId: string;
  let postId: string;

  const storage = liveStorage;

  async function fanReader(session: PasswordSession) {
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId, status: "ACTIVE", audience: "SUBSCRIBERS" } });
    return SpaceReader.openSpace(atLexicons.fans.foryour.audience, SpaceRef.parse(space.spaceUri), {
      didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
      delegationTokenProvider: delegationTokenProviderFor(session),
      clientAttestationProvider: clientAttestationProviderFor(clientId, attestationSigner),
    });
  }

  async function fanRead(session: PasswordSession) {
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId, status: "ACTIVE", audience: "SUBSCRIBERS" } });
    const r = SpaceReader.openSpace(atLexicons.fans.foryour.audience, SpaceRef.parse(space.spaceUri), {
      didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
      delegationTokenProvider: delegationTokenProviderFor(session),
      clientAttestationProvider: clientAttestationProviderFor(clientId, attestationSigner),
    });
    const records: Array<{ uri: string; record: Record<string, unknown> }> = [];
    for await (const record of r.allRecords()) {
      records.push(record as unknown as { uri: string; record: Record<string, unknown> });
    }
    return records;
  }

  beforeAll(async () => {
    creatorId = (await prisma.creator.findUniqueOrThrow({ where: { did: creatorDid } })).id;
    // Fresh state: the step 02 block canceled the fan and seeded a
    // stand-in-schema space. Reactivate; retire that space so the repository
    // creates a real one through the store.
    await prisma.subscription.updateMany({ where: { tierId }, data: { status: "ACTIVE" } });
    await prisma.audienceSpace.updateMany({ where: { creatorId }, data: { status: "RETIRED" } });

    const publicPds = fakePublishAtRecord();
    repo = new AtprotoSpacesContentRepository(prisma, {
      publishAtRecord: publicPds.publish,
      deleteAtRecord: fakeDeleteAtRecord().del,
      readAtRecord: fakeReadAtRecord,
      listAtRecords: async () => ({ records: [] }),
      crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (key) => wrapContentKey(key, WRAP_SECRET) },
      config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
      spaceStore: createLexAudienceSpaceStore(async (did) => {
        if (did !== creatorDid) throw new Error(`no session for ${did}`);
        return creatorSession;
      }),
      managingApp,
      isSpacesCreator: () => true,
      readMediaBytes: (key) => storage.getObjectBytes({ key }),
    });
  });

  it("creates the audience space on the PDS and writes the encrypted post into it", async () => {
    const post = await repo.createPost({ creatorId, visibility: "SUBSCRIBERS", text: "live secret body" });
    postId = post.id;
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId, status: "ACTIVE" } });
    expect(row.accessPolicyUri).toBe(space.spaceUri);
    expect(row.sourceUri).toMatch(/^at:space\//);
  });

  it("lets an active subscriber read it and decrypt it with the granted key", async () => {
    const records = await fanRead(fanSession);
    expect(records).toHaveLength(1);
    const row = await prisma.post.findUniqueOrThrow({ where: { id: postId } });
    const body = records[0]!.record.encryptedBody as { keyRef: string; iv: string; ciphertext: string; algorithm: "AES-256-GCM" };
    expect(body.keyRef).toBe(row.sourceUri);
    expect(records[0]!.record.text).toBe("");
    const key = await prisma.contentKey.findUniqueOrThrow({ where: { subjectUri: body.keyRef } });
    expect(decryptText(body, unwrapContentKey(key.wrappedKey, WRAP_SECRET))).toBe("live secret body");
  });

  it("denies a non-subscriber", async () => {
    await expect(fanRead(otherFanSession)).rejects.toMatchObject({ error: "SpaceNotFound" });
  });

  it("keeps the post off the creator's public repo", async () => {
    const res = await fetch(`${net.pds.url}/xrpc/com.atproto.repo.listRecords?repo=${creatorDid}&collection=fans.foryour.post`);
    expect(await res.json()).toEqual({ records: [] });
  });

  it("deleting the post removes it from the space", async () => {
    await repo.deletePost(postId, creatorId);
    expect(await fanRead(fanSession)).toHaveLength(0);
  });

  it("stores attached media encrypted in the space, readable only through it", async () => {
    const plain = Buffer.from("not-really-a-png but private bytes");
    const storageKey = `live/${Date.now()}`;
    storage.objects.set(storageKey, plain);
    const asset = await prisma.mediaAsset.create({
      data: { creatorId, storageKey, mimeType: "image/png", size: plain.length, status: "READY" },
    });
    const post = await repo.createPost({
      creatorId,
      visibility: "SUBSCRIBERS",
      text: "with media",
      media: [{ mediaAssetId: asset.id, sortOrder: 0 }],
    });
    const stored = await prisma.mediaAsset.findUniqueOrThrow({ where: { id: asset.id } });

    // The subscriber sees the post and the media record, and the post links it.
    const records = await fanRead(fanSession);
    const postRec = records.find((r) => r.record.$type === "fans.foryour.post")!;
    const mediaRec = records.find((r) => r.record.$type === "fans.foryour.media")!;
    expect((postRec.record.media as Array<{ uri: string }>)[0]!.uri).toBe(stored.sourceUri);
    const encryption = mediaRec.record.encryption as { algorithm: "AES-256-GCM"; keyRef: string; iv: string };
    expect(encryption.keyRef).toBe(stored.sourceUri);

    // ...fetches the blob through the space and decrypts it with the media key.
    const blobRes = await (await fanReader(fanSession)).getBlob({ repo: creatorDid as `did:${string}:${string}`, cid: stored.pdsBlobCid! });
    const ciphertext = Buffer.from(blobRes.body as Uint8Array);
    expect(ciphertext.includes(plain)).toBe(false);
    const key = await prisma.contentKey.findUniqueOrThrow({ where: { subjectUri: stored.sourceUri! } });
    const decrypted = decryptBytes(
      { algorithm: encryption.algorithm, iv: encryption.iv, ciphertext: ciphertext.toString("base64") },
      unwrapContentKey(key.wrappedKey, WRAP_SECRET),
    );
    expect(decrypted.equals(plain)).toBe(true);

    // The public blob endpoint refuses a blob only space records reference.
    const pub = await fetch(`${net.pds.url}/xrpc/com.atproto.sync.getBlob?did=${creatorDid}&cid=${stored.pdsBlobCid}`);
    expect(pub.status).toBe(400);
    expect(((await pub.json()) as { error?: string }).error).toBe("BlobNotFound");

    // A non-subscriber can't fetch it through the space either.
    await expect(
      (await fanReader(otherFanSession)).getBlob({ repo: creatorDid as `did:${string}:${string}`, cid: stored.pdsBlobCid! }),
    ).rejects.toMatchObject({ error: "SpaceNotFound" });

    await repo.deletePost(post.id, creatorId);
    expect(await fanRead(fanSession)).toHaveLength(0);
  });

  it("step 06d: restores lost object storage from the space through the real PDS", async () => {
    const asCreator = async (did: string) => {
      if (did !== creatorDid) throw new Error(`no session for ${did}`);
      return creatorSession;
    };
    const plain = Buffer.from("restore-me: private bytes from the space");
    const storageKey = `live/restore/${Date.now()}`;
    storage.objects.set(storageKey, plain);
    const asset = await prisma.mediaAsset.create({
      data: { creatorId, storageKey, mimeType: "image/png", size: plain.length, status: "READY" },
    });
    await repo.createPost({ creatorId, visibility: "SUBSCRIBERS", text: "restore media", media: [{ mediaAssetId: asset.id, sortOrder: 0 }] });
    storage.objects.delete(storageKey);

    const readerOptions = { getAgent: asCreator, didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }) };
    const restorer = new SpaceMediaRestorer(prisma, {
      puller: createLexSpaceRepoPuller(readerOptions),
      blobReader: createLexSpaceBlobReader(readerOptions),
      unwrapKey: (w) => unwrapContentKey(w, WRAP_SECRET),
      decryptBytes: (p, k) => decryptBytes(p as Parameters<typeof decryptBytes>[0], k),
      readMediaBytes: async (key) => storage.objects.get(key) ?? null,
      writeMediaBytes: (key, bytes, contentType) => storage.putObjectBytes({ key, bytes, contentType }),
    });
    const [report] = await restorer.restore({ creatorDids: [creatorDid], execute: true });
    expect(report!.outcomes.restored).toBe(1);
    expect(report!.outcomes["decrypt-failed"] ?? 0).toBe(0);
    expect(Buffer.from(storage.objects.get(storageKey)!).equals(plain)).toBe(true);
  });

  it("the sync worker pulls a verified copy, then follows an outside delete incrementally", async () => {
    const asCreator = async (did: string) => {
      if (did !== creatorDid) throw new Error(`no session for ${did}`);
      return creatorSession;
    };
    const syncer = new AudienceSpaceSyncer(prisma, {
      puller: createLexSpaceRepoPuller({
        getAgent: asCreator,
        didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
      }),
      graceMs: 0,
    });
    const post = await repo.createPost({ creatorId, visibility: "SUBSCRIBERS", text: "synced" });
    const row = await prisma.post.findUniqueOrThrow({ where: { id: post.id } });
    const sync = async () => {
      const results = await syncer.syncAll({ creatorDids: [creatorDid] });
      expect(results).toHaveLength(1);
      return results[0]!;
    };

    // First pull: a full snapshot, verified against the repo's commit.
    expect(await sync()).toMatchObject({ ok: true, pullType: "snapshot", skipped: 0 });
    const state = await prisma.spaceRepoSync.findFirstOrThrow({ where: { audienceSpace: { creatorId, status: "ACTIVE" } } });
    expect(state.rev).toBeTruthy();
    expect(state.state?.length).toBeGreaterThan(0);
    const copy = await prisma.spaceRecordCopy.findUniqueOrThrow({ where: { uri: row.sourceUri! } });
    expect(copy.cid).toBe(row.sourceCid);

    // Second pull: incremental from our head, nothing new.
    expect(await sync()).toMatchObject({ ok: true, pullType: "changes", applied: 0 });

    // Another client deletes the record: the incremental pull sees it and the
    // worker soft-deletes the row and drops its key.
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId, status: "ACTIVE" } });
    await createLexAudienceSpaceStore(asCreator).deleteSpaceRecord(creatorDid, space.spaceUri, {
      collection: "fans.foryour.post",
      rkey: row.sourceUri!.split("/").pop()!,
    });
    expect(await sync()).toMatchObject({ ok: true, pullType: "changes", applied: 1 });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).not.toBeNull();
    expect(await prisma.contentKey.count({ where: { subjectUri: row.sourceUri! } })).toBe(0);
    expect(await prisma.spaceRecordCopy.count({ where: { uri: row.sourceUri! } })).toBe(0);
  });
});

describe("Spaces live: step 04b migration of legacy gated content", () => {
  // One deployment: the same wrap secret and object storage as the step 03
  // block, whose space posts a rollback brings back too.
  const WRAP_SECRET = LIVE_WRAP_SECRET;
  const storage = liveStorage;
  let creatorId: string;
  let migrator: SpacesMigrator;
  let jobs = 0;
  const asCreator = async (did: string) => {
    if (did !== creatorDid) throw new Error(`no session for ${did}`);
    return creatorSession;
  };
  const run = async () => (await migrator.run({ creatorDids: [creatorDid], jobId: `00000000-0000-4000-8000-${String(++jobs).padStart(12, "0")}` }))[0]!;
  const item = (sourceId: string) =>
    prisma.spacesMigrationItem.findFirstOrThrow({ where: { sourceId, migration: { creatorId } } });
  const legacyPost = (text: string, opts: { tier?: boolean } = {}) =>
    prisma.post.create({
      data: { creatorId, text, visibility: opts.tier ? "TIER" : "SUBSCRIBERS", minimumTierId: opts.tier ? tierId : null },
    });
  /** The creator's records in a space, as a verified snapshot. */
  const snapshot = async (spaceUri: string) => {
    const pulled = await createLexSpaceRepoPuller({
      getAgent: asCreator,
      didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
    }).pull({ spaceUri, authorityDid: creatorDid, repoDid: creatorDid, lookup: async () => null });
    return pulled.type === "snapshot" ? pulled.records : [];
  };

  beforeAll(async () => {
    creatorId = (await prisma.creator.findUniqueOrThrow({ where: { did: creatorDid } })).id;
    await prisma.subscription.updateMany({ where: { tierId }, data: { status: "ACTIVE" } });
    const readerOptions = { getAgent: asCreator, didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }) };
    migrator = new SpacesMigrator(prisma, {
      spaceStore: createLexAudienceSpaceStore(asCreator),
      puller: createLexSpaceRepoPuller(readerOptions),
      blobReader: createLexSpaceBlobReader(readerOptions),
      crypto: {
        generateContentKey,
        encryptText,
        encryptBytes,
        wrapKey: (key) => wrapContentKey(key, WRAP_SECRET),
        unwrapKey: (wrapped) => unwrapContentKey(wrapped, WRAP_SECRET),
        decryptText: (payload, key) => decryptText(payload as Parameters<typeof decryptText>[0], key),
        decryptBytes: (payload, key) => decryptBytes(payload as Parameters<typeof decryptBytes>[0], key),
      },
      managingApp,
      sourceApp: "foryour.fans",
      readMediaBytes: (key) => storage.getObjectBytes({ key }),
      isEligible: () => true,
      checkSession: async (did) => void (await asCreator(did)),
      writeIntervalMs: 0,
    });
  });

  afterAll(async () => {
    await prisma.spacesCreatorMigration.deleteMany({ where: { creatorId } });
    await prisma.spacesMigrationJournal.deleteMany({ where: { creatorId } });
  });

  it("dry run, then copies text, tier and image posts into spaces and verifies them against the PDS", async () => {
    const text = await legacyPost("legacy subscribers body");
    const tier = await legacyPost("legacy tier body", { tier: true });
    const withImage = await legacyPost("legacy with image");
    const bytes = new Uint8Array(Array.from({ length: 2048 }, (_, i) => i % 251));
    const storageKey = `live-migration/${Date.now()}`;
    storage.objects.set(storageKey, bytes);
    const asset = await prisma.mediaAsset.create({
      data: { creatorId, storageKey, mimeType: "image/png", size: bytes.length, status: "READY" },
    });
    await prisma.postMedia.create({ data: { postId: withImage.id, mediaAssetId: asset.id, sortOrder: 0 } });

    const spacesBefore = await prisma.audienceSpace.count({ where: { creatorId } });
    const [dry] = await migrator.plan([creatorDid]);
    expect(dry).toMatchObject({ state: "LEGACY", posts: { legacy: 3 }, plan: { create: 4 } });
    expect(await prisma.audienceSpace.count({ where: { creatorId } })).toBe(spacesBefore);
    expect(await prisma.spacesCreatorMigration.count({ where: { creatorId } })).toBe(0);

    const report = await run();
    expect(report).toMatchObject({ state: "VERIFIED", written: 4, verified: 4, verifyMismatches: 0, unexpectedRecords: 0 });

    // The copies are on the PDS, in the right spaces, and the media blob
    // decrypts to the original bytes through the real getBlob.
    const tierItem = await item(tier.id);
    const tierSpace = await prisma.audienceSpace.findUniqueOrThrow({ where: { id: tierItem.audienceSpaceId! } });
    expect(tierSpace).toMatchObject({ audience: "TIER", minimumTierId: tierId });
    const tierRecords = await snapshot(tierSpace.spaceUri);
    expect(tierRecords.map((r) => r.cid)).toContain(tierItem.targetCid);
    const mediaItem = await item(asset.id);
    const mediaSpace = await prisma.audienceSpace.findUniqueOrThrow({ where: { id: mediaItem.audienceSpaceId! } });
    const blob = await createLexSpaceBlobReader({ getAgent: asCreator, didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }) }).getBlob({
      spaceUri: mediaSpace.spaceUri,
      authorityDid: creatorDid,
      repoDid: creatorDid,
      cid: mediaItem.blobCid!,
    });
    const mediaRecord = (await snapshot(mediaSpace.spaceUri)).find((r) => r.cid === mediaItem.targetCid)!;
    const iv = (mediaRecord.value.encryption as { iv: string }).iv;
    const plain = decryptBytes(
      { algorithm: "AES-256-GCM", iv, ciphertext: Buffer.from(blob).toString("base64") },
      unwrapContentKey(mediaItem.wrappedKey!, WRAP_SECRET),
    );
    expect(Buffer.from(plain).equals(Buffer.from(bytes))).toBe(true);

    // An entitled fan's client can sync the staged copy (the space admits
    // them); nothing in our DB points at it yet.
    const subsSpace = await prisma.audienceSpace.findUniqueOrThrow({ where: { id: (await item(text.id)).audienceSpaceId! } });
    const fanReaderForSubs = SpaceReader.openSpace(atLexicons.fans.foryour.audience, SpaceRef.parse(subsSpace.spaceUri), {
      didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
      delegationTokenProvider: delegationTokenProviderFor(fanSession),
      clientAttestationProvider: clientAttestationProviderFor(clientId, attestationSigner),
    });
    const seen: string[] = [];
    for await (const r of fanReaderForSubs.allRecords()) seen.push(r.cid.toString());
    expect(seen).toContain((await item(text.id)).targetCid);
    expect(await prisma.post.findUniqueOrThrow({ where: { id: text.id } })).toMatchObject({
      text: "legacy subscribers body",
      isAuthoritative: true,
      sourceUri: null,
    });

    // Rerun: nothing to write.
    expect(await run()).toMatchObject({ state: "VERIFIED", written: 0 });
  });

  it("follows an edit, a delete, and an outside delete of a copy", async () => {
    const edited = await legacyPost("before edit");
    const deleted = await legacyPost("to be deleted");
    const tampered = await legacyPost("copy deleted elsewhere");
    expect(await run()).toMatchObject({ state: "VERIFIED", written: 3 });

    await prisma.post.update({ where: { id: edited.id }, data: { text: "after edit" } });
    await prisma.post.update({ where: { id: deleted.id }, data: { deletedAt: new Date() } });
    const t = await item(tampered.id);
    const space = await prisma.audienceSpace.findUniqueOrThrow({ where: { id: t.audienceSpaceId! } });
    await createLexAudienceSpaceStore(asCreator).deleteSpaceRecord(creatorDid, space.spaceUri, {
      collection: "fans.foryour.post",
      rkey: t.targetRkey!,
    });

    // This pass rewrites the edit, removes the delete, and catches the
    // missing copy at verification.
    const pass = await run();
    expect(pass).toMatchObject({ written: 1, removed: 1, verifyMismatches: 1, state: "COPYING" });
    expect(await item(deleted.id)).toMatchObject({ state: "REMOVED" });
    const records = (await snapshot(space.spaceUri)).map((r) => r.rkey);
    expect(records).not.toContain((await item(deleted.id)).targetRkey);

    expect(await run()).toMatchObject({ state: "VERIFIED", written: 1 });
    expect((await snapshot(space.spaceUri)).map((r) => r.rkey)).toContain(t.targetRkey);
  });

  it("removing a copy that is already gone from the PDS succeeds", async () => {
    const p = await legacyPost("gone twice");
    await run();
    const i = await item(p.id);
    const space = await prisma.audienceSpace.findUniqueOrThrow({ where: { id: i.audienceSpaceId! } });
    const store = createLexAudienceSpaceStore(asCreator);
    await store.deleteSpaceRecord(creatorDid, space.spaceUri, { collection: "fans.foryour.post", rkey: i.targetRkey! });
    await prisma.post.update({ where: { id: p.id }, data: { deletedAt: new Date() } });
    const pass = await run();
    expect(pass.removed).toBe(1);
    expect(await item(p.id)).toMatchObject({ state: "REMOVED", attempts: 0 });
  });

  it("cuts over: rows point at the verified copies, and the key decrypts what a fan's client syncs", async () => {
    const p = await legacyPost("cut over body");
    expect(await run()).toMatchObject({ state: "VERIFIED" });
    expect(await migrator.cutover(creatorDid, { jobId: "00000000-0000-4000-8000-00000000c001", dryRun: true })).toMatchObject({ outcome: "ready" });
    const report = await migrator.cutover(creatorDid, { jobId: "00000000-0000-4000-8000-00000000c002" });
    expect(report.outcome).toBe("cut-over");

    const row = await prisma.post.findUniqueOrThrow({ where: { id: p.id }, include: { contentKey: true } });
    expect(row).toMatchObject({ text: "", isAuthoritative: false });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { spaceUri: row.accessPolicyUri! } });
    const reader = SpaceReader.openSpace(atLexicons.fans.foryour.audience, SpaceRef.parse(space.spaceUri), {
      didResolver: createDidResolver({ plcDirectoryUrl: net.plc.url }),
      delegationTokenProvider: delegationTokenProviderFor(fanSession),
      clientAttestationProvider: clientAttestationProviderFor(clientId, attestationSigner),
    });
    let body: { algorithm: string; iv: string; ciphertext: string } | undefined;
    for await (const r of reader.allRecords()) {
      if (r.cid.toString() === row.sourceCid) body = (r.record as { encryptedBody: typeof body }).encryptedBody;
    }
    expect(decryptText(body as Parameters<typeof decryptText>[0], unwrapContentKey(row.contentKey!.wrappedKey, WRAP_SECRET))).toBe("cut over body");
    expect(await prisma.spacesCreatorMigration.findUniqueOrThrow({ where: { creatorId } })).toMatchObject({ state: "SPACES_PRIMARY" });
  });

  it("rolls back after cutover, including a post written into the space after cutover, then re-verifies", async () => {
    const repo = new AtprotoSpacesContentRepository(prisma, {
      publishAtRecord: fakePublishAtRecord().publish,
      deleteAtRecord: fakeDeleteAtRecord().del,
      readAtRecord: fakeReadAtRecord,
      listAtRecords: async () => ({ records: [] }),
      crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (key) => wrapContentKey(key, WRAP_SECRET) },
      config: { sourceApp: "foryour.fans", gatedContentEnabled: true },
      spaceStore: createLexAudienceSpaceStore(asCreator),
      managingApp,
      isSpacesCreator: async (c) => (await spacesRoutingFor(prisma, c.id)) !== "private",
      readMediaBytes: (key) => storage.getObjectBytes({ key }),
    });
    const fresh = await repo.createPost({ creatorId, visibility: "SUBSCRIBERS", text: "written after cutover" });
    const freshRow = await prisma.post.findUniqueOrThrow({ where: { id: fresh.id } });
    expect(freshRow.accessPolicyUri).toMatch(/^at:space\//);

    const dry = await migrator.rollback(creatorDid, { jobId: "00000000-0000-4000-8000-00000000a001", dryRun: true });
    expect(dry).toMatchObject({ outcome: "ready" });
    const report = await migrator.rollback(creatorDid, { jobId: "00000000-0000-4000-8000-00000000a002" });
    expect(report.reason).toBeUndefined();
    expect(report).toMatchObject({ outcome: "rolled-back", orphansLeft: 0 });
    expect(report.postsRestored).toBeGreaterThanOrEqual(2);

    expect(await prisma.post.findUniqueOrThrow({ where: { id: fresh.id } })).toMatchObject({
      text: "written after cutover",
      isAuthoritative: true,
      sourceUri: null,
    });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { spaceUri: freshRow.accessPolicyUri! } });
    expect((await snapshot(space.spaceUri)).map((r) => r.cid.toString())).not.toContain(freshRow.sourceCid);
    expect(await spacesRoutingFor(prisma, creatorId)).toBe("private");

    // The copy job picks the creator up again from the restored legacy rows.
    expect(await run()).toMatchObject({ state: "VERIFIED", unexpectedRecords: 0 });
  });
});

describe("Spaces live: step 06c space lifecycle on the real PDS", () => {
  const asCreator = async (did: string) => {
    if (did !== creatorDid) throw new Error(`no session for ${did}`);
    return creatorSession;
  };
  const admin = createLexAudienceSpaceAdmin(asCreator);
  const store = createLexAudienceSpaceStore(asCreator);

  it("inspects a healthy space, sees drift, and restores our policy", async () => {
    const { spaceUri } = await store.createAudienceSpace(creatorDid, { managingApp, skey: nextTid() });
    expect(await admin.inspect(creatorDid, spaceUri)).toEqual({
      state: "ok",
      policy: { type: "managedspace", managingApp, publishPolicy: false },
    });
    await admin.restorePolicy(creatorDid, spaceUri, "did:web:someone-else.test#other_app");
    expect(await admin.inspect(creatorDid, spaceUri)).toMatchObject({
      state: "ok",
      policy: { managingApp: "did:web:someone-else.test#other_app" },
    });
    await admin.restorePolicy(creatorDid, spaceUri, managingApp);
    expect(await admin.inspect(creatorDid, spaceUri)).toMatchObject({ state: "ok", policy: { managingApp } });
  });

  it("lists an orphan as empty until something is written to it", async () => {
    const { spaceUri } = await store.createAudienceSpace(creatorDid, { managingApp, skey: nextTid() });
    expect((await admin.listOwned(creatorDid)).find((s) => s.spaceUri === spaceUri)).toEqual({ spaceUri, hasRepo: false });
    await store.putSpaceRecord(creatorDid, spaceUri, {
      collection: "fans.foryour.post",
      rkey: nextTid(),
      record: { text: "", visibility: "subscribers", createdAt: new Date().toISOString() },
    });
    expect((await admin.listOwned(creatorDid)).find((s) => s.spaceUri === spaceUri)).toEqual({ spaceUri, hasRepo: true });
  });

  it("a deleted space reads as SpaceNotFound on PDS 0.6.1: flagged, then dropped on operator confirmation", async () => {
    const creatorId = (await prisma.creator.findUniqueOrThrow({ where: { did: creatorDid } })).id;
    await prisma.audienceSpace.updateMany({ where: { creatorId, status: "ACTIVE" }, data: { status: "RETIRED" } });
    const repo = new AtprotoSpacesContentRepository(prisma, {
      publishAtRecord: fakePublishAtRecord().publish,
      deleteAtRecord: fakeDeleteAtRecord().del,
      readAtRecord: fakeReadAtRecord,
      listAtRecords: async () => ({ records: [] }),
      crypto: { generateContentKey, encryptText, encryptBytes, wrapKey: (key) => wrapContentKey(key, LIVE_WRAP_SECRET) },
      config: { sourceApp: "foryour.fans", gatedContentEnabled: false },
      spaceStore: store,
      managingApp,
      isSpacesCreator: () => true,
      readMediaBytes: (key) => liveStorage.getObjectBytes({ key }),
    });
    const post = await repo.createPost({ creatorId, visibility: "SUBSCRIBERS", text: "about to vanish" });
    const space = await prisma.audienceSpace.findFirstOrThrow({ where: { creatorId, status: "ACTIVE" } });

    await admin.deleteSpace(creatorDid, space.spaceUri);
    // getSpace answers SpaceNotFound for a deleted space, not SpaceDeleted
    // (that only comes from a notification registration).
    expect(await admin.inspect(creatorDid, space.spaceUri)).toEqual({ state: "not-found" });

    const lifecycle = new SpaceLifecycle(prisma, { admin, managingApp, confirmMs: 0 });
    expect((await lifecycle.checkSpace(space)).outcome).toBe("not-found");
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).toBeNull();
    expect(await lifecycle.confirmDeleted(space.spaceUri, { execute: true })).toMatchObject({
      now: "dropped",
      dropped: { posts: 1, keys: 1 },
    });
    expect((await prisma.post.findUniqueOrThrow({ where: { id: post.id } })).deletedAt).not.toBeNull();
    expect(await prisma.audienceSpace.findUniqueOrThrow({ where: { id: space.id } })).toMatchObject({ status: "DELETED" });
    expect(await prisma.contentKey.count({ where: { postId: post.id } })).toBe(0);
    // Gone from the PDS listing too.
    expect((await admin.listOwned(creatorDid)).map((s) => s.spaceUri)).not.toContain(space.spaceUri);
  });
});

describe("Spaces live: creator key vault on the real PDS", () => {
  const asCreator = async (did: string) => {
    if (did !== creatorDid) throw new Error(`no session for ${did}`);
    return creatorSession;
  };

  it("creates a personal-space vault, seals keys into it, and restores a lost key from it", async () => {
    const creatorId = (await prisma.creator.findUniqueOrThrow({ where: { did: creatorDid } })).id;
    const store = createLexKeyVaultStore(asCreator);
    const vault = new CreatorKeyVault(prisma, {
      store,
      unwrapKey: (w) => unwrapContentKey(w, LIVE_WRAP_SECRET),
      wrapKey: (k) => wrapContentKey(k, LIVE_WRAP_SECRET),
      scryptLogN: 15,
    });
    for (let i = 0; i < 2; i++) {
      await prisma.contentKey.create({
        data: {
          creatorId,
          subjectUri: `at:space/${creatorDid}/fans.foryour.audience/3vault/${creatorDid}/fans.foryour.post/3v${i}${Date.now()}`,
          subjectType: "post",
          wrappedKey: wrapContentKey(generateContentKey(), LIVE_WRAP_SECRET),
          audience: "SUBSCRIBERS",
        },
      });
    }
    const keysBefore = await prisma.contentKey.count({ where: { creatorId } });
    const setUp = await vault.setUp(creatorId, "a long live passphrase");
    expect(setUp).toMatchObject({ failed: 0, total: keysBefore });

    // Really on the PDS: a recovery key and one record per content key.
    const recovery = await store.getRecoveryKey(creatorDid);
    expect((recovery!.sealedKey as { format: string }).format).toBe("foryour.fans/recovery-key");
    expect((await store.listContentKeys(creatorDid)).length).toBe(keysBefore);
    // Idempotent: setting up the vault twice keeps one vault.
    await store.ensureVault(creatorDid);

    // Lose one key from our database, then restore it from the creator's account.
    const victim = await prisma.contentKey.findFirstOrThrow({ where: { creatorId }, orderBy: { createdAt: "desc" } });
    const original = unwrapContentKey(victim.wrappedKey, LIVE_WRAP_SECRET);
    await prisma.contentKey.delete({ where: { id: victim.id } });
    await expect(vault.restore(creatorId, "not the live passphrase")).rejects.toThrow(/wrong passphrase/);
    const restored = await vault.restore(creatorId, "a long live passphrase");
    expect(restored).toMatchObject({ restored: 1, unreadable: 0 });
    const back = await prisma.contentKey.findUniqueOrThrow({ where: { subjectUri: victim.subjectUri } });
    expect(unwrapContentKey(back.wrappedKey, LIVE_WRAP_SECRET).equals(original)).toBe(true);
  });
});
