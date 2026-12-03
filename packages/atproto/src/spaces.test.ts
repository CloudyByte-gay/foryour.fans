import { P256Keypair, Secp256k1Keypair } from "@atproto/crypto";
import { SpacePermission } from "@atproto/oauth-scopes";
import { createServiceJwt } from "@atproto/xrpc-server";
import { describe, expect, it } from "vitest";
import {
  AUDIENCE_SPACE_TYPE,
  MANAGEDSPACE_CHECK_ACCESS_LXM,
  SpaceServiceAuthError,
  audienceSpaceUri,
  creatorSpacesScope,
  grantsCreatorSpacesScope,
  KEY_VAULT_SPACE_TYPE,
  keyVaultUri,
  isSupportedSpacesHost,
  parseSpaceRef,
  verifyCheckAccessAuth,
  type JtiReplayGuard,
} from "./spaces.js";

const AUTHORITY = "did:plc:creatorauthority1234567";
const MANAGING_APP = "did:web:foryour.fans#foryour_fans_spaces";

function memoryReplayGuard(): JtiReplayGuard {
  const seen = new Set<string>();
  return async (jti) => {
    if (seen.has(jti)) return false;
    seen.add(jti);
    return true;
  };
}

async function setup() {
  const keypair = await Secp256k1Keypair.create();
  const resolved: string[] = [];
  const base = {
    managingApp: MANAGING_APP,
    isKnownAuthority: async (did: string) => did === AUTHORITY,
    resolveSigningKey: async (did: string) => {
      resolved.push(did);
      if (did !== AUTHORITY) throw new Error("unknown DID");
      return keypair.did();
    },
    replayGuard: memoryReplayGuard(),
  };
  const sign = (overrides: Partial<{ iss: string; aud: string; lxm: string | null; exp: number; keypair: typeof keypair }> = {}) =>
    createServiceJwt({
      iss: overrides.iss ?? AUTHORITY,
      aud: overrides.aud ?? MANAGING_APP,
      lxm: overrides.lxm === undefined ? MANAGEDSPACE_CHECK_ACCESS_LXM : overrides.lxm,
      exp: overrides.exp,
      keypair: overrides.keypair ?? keypair,
    });
  return { keypair, base, sign, resolved };
}

async function expectAuthError(promise: Promise<unknown>, code: SpaceServiceAuthError["code"]) {
  await expect(promise).rejects.toBeInstanceOf(SpaceServiceAuthError);
  await promise.catch((error: SpaceServiceAuthError) => expect(error.code).toBe(code));
}

describe("space identities", () => {
  it("builds and parses audience space URIs", () => {
    const uri = audienceSpaceUri(AUTHORITY, "3kabc123");
    expect(uri).toBe(`at:space/${AUTHORITY}/${AUDIENCE_SPACE_TYPE}/3kabc123`);
    expect(parseSpaceRef(uri)).toEqual({ spaceDid: AUTHORITY, spaceType: AUDIENCE_SPACE_TYPE, skey: "3kabc123", uri });
  });

  it("rejects non-space URIs", () => {
    expect(parseSpaceRef(`at://${AUTHORITY}/fans.foryour.post/abc`)).toBeNull();
    expect(parseSpaceRef("nonsense")).toBeNull();
    expect(() => audienceSpaceUri("not-a-did", "k")).toThrow(TypeError);
  });
});

describe("creatorSpacesScope", () => {
  it("is two space scopes: create + manage on the creator's own audience spaces, and their key vault", () => {
    const [audience, vault, ...rest] = creatorSpacesScope().split(" ");
    expect(rest).toEqual([]);
    const a = SpacePermission.fromString(audience!);
    expect(a).not.toBeNull();
    expect(a!.spaceType).toBe(AUDIENCE_SPACE_TYPE);
    expect(a!.authority).toBe("self");
    expect(a!.matches({ spaceType: AUDIENCE_SPACE_TYPE, authority: "self", skey: "x", manage: "create" })).toBe(true);
    // Never other space types.
    expect(a!.matches({ spaceType: "com.example.forum", authority: "self", skey: "x", manage: "create" })).toBe(false);

    const v = SpacePermission.fromString(vault!);
    expect(v!.spaceType).toBe(KEY_VAULT_SPACE_TYPE);
    expect(v!.matches({ spaceType: KEY_VAULT_SPACE_TYPE, authority: "self", skey: "self", manage: "create" })).toBe(true);
    expect(v!.matches({ spaceType: KEY_VAULT_SPACE_TYPE, authority: "self", skey: "self", action: "read" })).toBe(true);
    // Record writes are scoped to the space type's declared collections at
    // token issuance (withDefaultCollections), as for the audience scope.
    // The vault can't be deleted or re-policied through our grant.
    expect(v!.matches({ spaceType: KEY_VAULT_SPACE_TYPE, authority: "self", skey: "self", manage: "delete" })).toBe(false);
  });

  it("names the key vault by the creator's DID", () => {
    expect(keyVaultUri(AUTHORITY)).toBe(`at:space/${AUTHORITY}/${KEY_VAULT_SPACE_TYPE}/self`);
  });
});

describe("grantsCreatorSpacesScope", () => {
  const base = "atproto transition:generic";
  it("accepts our scopes as requested, and as an authorization server materializes them", () => {
    expect(grantsCreatorSpacesScope(`${base} ${creatorSpacesScope()}`)).toBe(true);
    // As at.hwsc.link returned them: collections filled in, params reordered.
    const materialized = [
      "space:fans.foryour.audience?collection=fans.foryour.media&collection=fans.foryour.post&manage=create&manage=update&manage=delete",
      "space:fans.foryour.keyVault?collection=fans.foryour.vaultContentKey&collection=fans.foryour.vaultRecoveryKey&manage=create",
    ].join(" ");
    expect(grantsCreatorSpacesScope(`${base} ${materialized}`)).toBe(true);
  });

  it("refuses a grant missing a space type or a manage right", () => {
    expect(grantsCreatorSpacesScope(base)).toBe(false);
    expect(grantsCreatorSpacesScope(undefined)).toBe(false);
    const [audience] = creatorSpacesScope().split(" ");
    expect(grantsCreatorSpacesScope(`${base} ${audience}`)).toBe(false); // no vault
    expect(
      grantsCreatorSpacesScope(`${base} space:fans.foryour.audience?manage=create space:fans.foryour.keyVault?manage=create`),
    ).toBe(false); // audience without update/delete
    expect(grantsCreatorSpacesScope(`${base} space:com.example.forum?manage=create&manage=update&manage=delete`)).toBe(false);
  });
});

describe("verifyCheckAccessAuth", () => {
  it("accepts a correctly signed authority call and returns the issuer", async () => {
    const { base, sign } = await setup();
    const jwt = await sign();
    await expect(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` })).resolves.toBe(AUTHORITY);
  });

  it("rejects a missing or malformed header", async () => {
    const { base } = await setup();
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: undefined }), "AuthMissing");
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: "Basic abc" }), "AuthMissing");
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: "Bearer not.a.jwt" }), "BadJwt");
  });

  it("never resolves keys for an unknown issuer (forged authority / SSRF gate)", async () => {
    const { base, sign, resolved } = await setup();
    const jwt = await sign({ iss: "did:web:attacker.example" });
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "UnknownAuthority");
    expect(resolved).toEqual([]);
  });

  it("rejects a known issuer signed with someone else's key", async () => {
    const { base } = await setup();
    const other = await Secp256k1Keypair.create();
    const jwt = await createServiceJwt({ iss: AUTHORITY, aud: MANAGING_APP, lxm: MANAGEDSPACE_CHECK_ACCESS_LXM, keypair: other });
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "BadJwt");
  });

  it("rejects the wrong audience, wrong lxm, and a missing lxm", async () => {
    const { base, sign } = await setup();
    for (const jwt of [
      await sign({ aud: "did:web:other.app#spaces" }),
      await sign({ aud: "did:web:foryour.fans" }),
      await sign({ lxm: "com.atproto.space.getRecord" }),
      await sign({ lxm: null }),
    ]) {
      await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "BadJwt");
    }
  });

  it("rejects an expired token", async () => {
    const { base, sign } = await setup();
    const jwt = await sign({ exp: Math.floor(Date.now() / 1000) - 5 });
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "BadJwt");
  });

  it("rejects a replayed token", async () => {
    const { base, sign } = await setup();
    const jwt = await sign();
    await verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` });
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "ReplayedJwt");
  });

  it("rejects a did#service issuer", async () => {
    const { base, sign } = await setup();
    const jwt = await sign({ iss: `${AUTHORITY}#atproto_labeler` });
    await expectAuthError(verifyCheckAccessAuth({ ...base, authorization: `Bearer ${jwt}` }), "BadJwt");
  });

  it("accepts a P-256 authority key too", async () => {
    const { base } = await setup();
    const p256 = await P256Keypair.create();
    const jwt = await createServiceJwt({ iss: AUTHORITY, aud: MANAGING_APP, lxm: MANAGEDSPACE_CHECK_ACCESS_LXM, keypair: p256 });
    await expect(
      verifyCheckAccessAuth({ ...base, resolveSigningKey: async () => p256.did(), authorization: `Bearer ${jwt}` }),
    ).resolves.toBe(AUTHORITY);
  });
});

describe("isSupportedSpacesHost", () => {
  it("matches exact https hostnames only", () => {
    const hosts = ["pds.example.com"];
    expect(isSupportedSpacesHost("https://pds.example.com", hosts)).toBe(true);
    expect(isSupportedSpacesHost("https://PDS.example.com/", hosts)).toBe(true);
    expect(isSupportedSpacesHost("https://evil.pds.example.com", hosts)).toBe(false);
    expect(isSupportedSpacesHost("http://pds.example.com", hosts)).toBe(false);
    expect(isSupportedSpacesHost("https://pds.example.com", [])).toBe(false);
    expect(isSupportedSpacesHost(null, hosts)).toBe(false);
    expect(isSupportedSpacesHost("http://localhost:2583", ["localhost"])).toBe(true);
  });
});
