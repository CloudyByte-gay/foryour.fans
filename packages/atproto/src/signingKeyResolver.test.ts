import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Secp256k1Keypair } from "@atproto/crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createSigningKeyResolver } from "./spaces.js";

/** A stand-in PLC directory that counts lookups and can rotate a key. */
const did = "did:plc:resolvercachetest0000001";
let key: Secp256k1Keypair;
let lookups = 0;
let server: Server;
let plcUrl: string;

function didDoc(k: Secp256k1Keypair) {
  return {
    "@context": ["https://www.w3.org/ns/did/v1"],
    id: did,
    alsoKnownAs: ["at://cache.test"],
    verificationMethod: [
      { id: `${did}#atproto`, type: "Multikey", controller: did, publicKeyMultibase: k.did().replace("did:key:", "") },
    ],
    service: [{ id: "#atproto_pds", type: "AtprotoPersonalDataServer", serviceEndpoint: "https://pds.cache.test" }],
  };
}

beforeAll(async () => {
  key = await Secp256k1Keypair.create();
  server = createServer((req, res) => {
    lookups++;
    if (req.url !== `/${encodeURIComponent(did)}` && req.url !== `/${did}`) {
      res.writeHead(404).end();
      return;
    }
    res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(didDoc(key)));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  plcUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

describe("createSigningKeyResolver (step 06e)", () => {
  it("resolves a DID's signing key once, then serves it from cache", async () => {
    lookups = 0;
    const resolve = createSigningKeyResolver({ plcUrl });
    const first = await resolve(did, false);
    expect(first).toBe(key.did());
    for (let i = 0; i < 50; i++) expect(await resolve(did, false)).toBe(key.did());
    expect(lookups).toBe(1);
  });

  it("picks up a rotated key when asked to refresh (what verifyJwt does after a bad signature)", async () => {
    lookups = 0;
    const resolve = createSigningKeyResolver({ plcUrl });
    const old = await resolve(did, false);
    key = await Secp256k1Keypair.create();
    expect(await resolve(did, false)).toBe(old); // cached
    expect(await resolve(did, true)).toBe(key.did());
    expect(await resolve(did, false)).toBe(key.did());
    expect(lookups).toBe(2);
  });

  it("re-fetches after the max TTL", async () => {
    lookups = 0;
    const resolve = createSigningKeyResolver({ plcUrl, staleTtlMs: 1, maxTtlMs: 5 });
    await resolve(did, false);
    await new Promise((r) => setTimeout(r, 20));
    await resolve(did, false);
    expect(lookups).toBe(2);
  });
});
