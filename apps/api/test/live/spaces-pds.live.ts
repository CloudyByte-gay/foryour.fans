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
import { AUDIENCE_SPACE_TYPE, createSigningKeyResolver, parseSpaceRef } from "@foryour-fans/atproto";
import { LikeService, PrivateContentRepository } from "@foryour-fans/content";
import { FakeObjectStorage, fixedResultMediaProcessor } from "@foryour-fans/media";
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

// A stand-in record type for the space; the real Lexicon is step 03.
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
