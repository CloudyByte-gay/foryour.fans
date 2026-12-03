import { IdResolver, MemoryCache } from "@atproto/identity";
import { SpacePermission } from "@atproto/oauth-scopes";
import { SpaceRef, isValidDid } from "@atproto/syntax";
import { verifyJwt } from "@atproto/xrpc-server";

/**
 * Protocol boundary for atproto Spaces (proposal 0016, public beta) — step 02
 * of prompts/atproto-spaces.md. Only the parts the managing-app access path
 * needs today: space identities, `space:` OAuth scopes, verification of the
 * space authority's service-auth call to `checkAccess`, and the supported-host
 * check. Record/blob/sync operations belong to step 03 (`@atproto/lex-space`).
 *
 * Every protocol primitive comes from a pinned SDK, never hand-rolled:
 * `SpaceRef` (@atproto/syntax), `SpacePermission` (@atproto/oauth-scopes),
 * `verifyJwt` (@atproto/xrpc-server). See docs/spaces-implementation.md.
 */

/** The exact upstream versions this boundary was written and reviewed against. */
export const SPACES_PROTOCOL_PINS = {
  proposal0016Commit: "9624615ac48b9c77ee1a37967e3dc8c13865dfc9",
  referencePds: "@atproto/pds@0.6.1",
  syntax: "@atproto/syntax@0.8.0",
  oauthScopes: "@atproto/oauth-scopes@0.6.0",
  xrpcServer: "@atproto/xrpc-server@0.13.20",
} as const;

/**
 * The space type every foryour.fans audience space uses. Reserved here; its
 * `"type": "space"` Lexicon and its entry in @foryour-fans/lexicons' NSID map
 * (with the authority republication that implies) land in step 03, with the
 * record collections the type declares.
 */
export const AUDIENCE_SPACE_TYPE = "fans.foryour.audience";

/** The XRPC method a managedspace host calls on its managing app. */
export const MANAGEDSPACE_CHECK_ACCESS_LXM = "com.atproto.managedspace.checkAccess";

export interface ParsedSpaceRef {
  spaceDid: string;
  spaceType: string;
  skey: string;
  /** Canonical `at:space/{spaceDid}/{spaceType}/{skey}` form. */
  uri: string;
}

/** Parse a space reference URI. Returns null for anything that is not one. */
export function parseSpaceRef(uri: string): ParsedSpaceRef | null {
  try {
    const ref = SpaceRef.parse(uri);
    return { spaceDid: ref.spaceDid, spaceType: ref.spaceType, skey: ref.skey, uri: ref.toString() };
  } catch {
    return null;
  }
}

/** Build the canonical URI of a creator's audience space. */
export function audienceSpaceUri(authorityDid: string, skey: string): string {
  if (!isValidDid(authorityDid)) {
    throw new TypeError(`Not a DID: ${authorityDid}`);
  }
  return new SpaceRef(authorityDid, AUDIENCE_SPACE_TYPE, skey).toString();
}

/** Spaces type of the creator's key vault (personal space, key `self`). */
export const KEY_VAULT_SPACE_TYPE = "fans.foryour.keyVault";

/**
 * The `space:` OAuth scopes a creator grants foryour.fans, space-separated:
 *
 * - their audience spaces (authority `self`): create them, set their
 *   managedspace policy, and write records into them. Fans need no `space:`
 *   scope: under managedspace, read access is decided by our `checkAccess`.
 * - their key vault (`fans.foryour.keyVault`, a personal space): create it
 *   and keep a sealed copy of each content key in it.
 */
export function creatorSpacesScope(): string {
  return [
    new SpacePermission("self", AUDIENCE_SPACE_TYPE, "*", undefined, ["read", "create", "update", "delete"], ["create", "update", "delete"]),
    new SpacePermission("self", KEY_VAULT_SPACE_TYPE, "*", undefined, ["read", "create", "update", "delete"], ["create"]),
  ]
    .map((p) => p.toString())
    .join(" ");
}

/**
 * True if a granted OAuth scope string covers every creator space
 * permission, however the authorization server spelled it. Servers rewrite
 * space scopes at issuance: they materialize the space type's declared
 * collections (`?collection=…&manage=…`) and may resolve `self` to the
 * account's DID, so an exact string comparison wrongly reports "not granted"
 * (seen on the POC site). Compared by what each permission allows instead.
 */
export function grantsCreatorSpacesScope(granted: string | undefined): boolean {
  if (!granted) return false;
  const have = granted
    .split(/\s+/)
    .filter((t) => t.startsWith("space:"))
    .flatMap((t) => {
      const p = SpacePermission.fromString(t);
      return p ? [p] : [];
    });
  return creatorSpacesScope()
    .split(" ")
    .every((token) => {
      const need = SpacePermission.fromString(token)!;
      const needManage: readonly string[] = need.manage ?? [];
      const needAction: readonly string[] = need.action;
      return have.some((g) => {
        const gotManage: readonly string[] = g.manage ?? [];
        const gotAction: readonly string[] = g.action;
        return (
          (g.spaceType === "*" || g.spaceType === need.spaceType) &&
          (g.authority === "*" || g.authority === need.authority || g.authority.startsWith("did:")) &&
          (g.skey === "*" || g.skey === need.skey) &&
          needManage.every((m) => gotManage.includes(m)) &&
          needAction.every((a) => gotAction.includes(a))
        );
      });
    });
}

/** The creator's key vault URI: `at:space/<did>/fans.foryour.keyVault/self`. */
export function keyVaultUri(creatorDid: string): string {
  if (!isValidDid(creatorDid)) throw new TypeError(`Invalid DID: ${creatorDid}`);
  return new SpaceRef(creatorDid as `did:${string}:${string}`, KEY_VAULT_SPACE_TYPE, "self").toString();
}

/** Thrown for any service-auth problem. `code` is the XRPC error name to return. */
export class SpaceServiceAuthError extends Error {
  constructor(
    readonly code: "AuthMissing" | "BadJwt" | "UnknownAuthority" | "ReplayedJwt",
    message: string,
  ) {
    super(message);
    this.name = "SpaceServiceAuthError";
  }
}

/** Resolves a DID to its atproto signing key (a `did:key`). */
export type SigningKeyResolver = (did: string, forceRefresh: boolean) => Promise<string>;

/**
 * Records a JWT id until it expires. Returns false if the id was already
 * seen (a replay). Production backs this with Redis `SET NX EX`.
 */
export type JtiReplayGuard = (jti: string, expiresAtSec: number) => Promise<boolean>;

export interface VerifyCheckAccessAuthOptions {
  /** The raw `Authorization` header. */
  authorization: string | undefined;
  /** Our managing-app service reference, `did#serviceId` — the JWT `aud`. */
  managingApp: string;
  /**
   * Gate run on the (still unverified) `iss` BEFORE any key resolution. Must
   * return true only for DIDs we already know as space authorities, so a
   * forged token can never make us resolve an arbitrary `did:web` (SSRF).
   */
  isKnownAuthority: (did: string) => Promise<boolean>;
  resolveSigningKey: SigningKeyResolver;
  replayGuard: JtiReplayGuard;
}

/**
 * Verify the service-auth JWT a space host sends to `checkAccess`. The
 * reference PDS (0.6.1, `resolveNotifyTarget`) signs it with the authority's
 * repo key, `iss` = the space authority DID, `aud` = the policy's
 * `managingApp`, `lxm` = checkAccess, 60 s expiry and a random `jti`.
 *
 * Returns the verified authority DID. The caller still has to check that it
 * is the authority of the `space` being asked about.
 */
export async function verifyCheckAccessAuth(opts: VerifyCheckAccessAuthOptions): Promise<string> {
  const header = opts.authorization ?? "";
  const match = /^Bearer\s+(\S+)$/i.exec(header);
  if (!match?.[1]) {
    throw new SpaceServiceAuthError("AuthMissing", "Service auth is required.");
  }
  const jwt = match[1];

  // Peek at `iss` only to gate key resolution; nothing is trusted until
  // verifyJwt checks the signature against that DID's own key.
  const claimedIss = unverifiedIssuer(jwt);
  if (!claimedIss || !isValidDid(claimedIss)) {
    // A `did#service` issuer (allowed by verifyJwt for labelers/feeds) is not
    // a space authority, so it is rejected here as well.
    throw new SpaceServiceAuthError("BadJwt", "Issuer must be a bare DID.");
  }
  if (!(await opts.isKnownAuthority(claimedIss))) {
    throw new SpaceServiceAuthError("UnknownAuthority", "Issuer is not a known space authority.");
  }

  let payload: Awaited<ReturnType<typeof verifyJwt>>;
  try {
    payload = await verifyJwt(jwt, opts.managingApp, MANAGEDSPACE_CHECK_ACCESS_LXM, (iss, forceRefresh) =>
      opts.resolveSigningKey(iss, forceRefresh),
    );
  } catch (error) {
    throw new SpaceServiceAuthError("BadJwt", error instanceof Error ? error.message : "Invalid service auth.");
  }
  if (payload.iss !== claimedIss) {
    throw new SpaceServiceAuthError("BadJwt", "Issuer mismatch.");
  }
  if (!payload.jti) {
    throw new SpaceServiceAuthError("BadJwt", "Service auth must carry a jti.");
  }
  if (!(await opts.replayGuard(payload.jti, payload.exp))) {
    throw new SpaceServiceAuthError("ReplayedJwt", "Service auth token was already used.");
  }
  return payload.iss;
}

function unverifiedIssuer(jwt: string): string | null {
  const part = jwt.split(".")[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, "base64url").toString("utf8")) as { iss?: unknown };
    return typeof payload.iss === "string" ? payload.iss : null;
  } catch {
    return null;
  }
}

/**
 * The real signing-key resolver: the `#atproto` verification method of the
 * DID document, via @atproto/identity (cached). Only ever called for DIDs
 * that passed `isKnownAuthority`.
 */
export function createSigningKeyResolver(
  options: { plcUrl?: string; timeoutMs?: number; staleTtlMs?: number; maxTtlMs?: number } = {},
): SigningKeyResolver {
  // Step 06e: cache DID documents. Without a cache every checkAccess call
  // (one per credential mint) fetched the authority's DID document from PLC.
  // A signature that fails against a cached key is retried by verifyJwt with
  // forceRefresh, so a rotated key is picked up at once; a stale entry is
  // served while it refreshes in the background, and dropped after maxTtl.
  const didCache = new MemoryCache(options.staleTtlMs ?? 5 * 60_000, options.maxTtlMs ?? 30 * 60_000);
  const resolver = new IdResolver({ plcUrl: options.plcUrl, timeout: options.timeoutMs ?? 3000, didCache });
  return (did, forceRefresh) => resolver.did.resolveAtprotoKey(did, forceRefresh);
}

/**
 * Whether a creator's PDS is on the operator's supported-hosts list. Exact
 * hostname match on an https URL (http only for loopback dev hosts); the
 * Spaces beta does not reach every PDS, and staging is limited to hosts we
 * have probed. An empty list supports nothing.
 */
export function isSupportedSpacesHost(pdsUrl: string | null | undefined, supportedHosts: readonly string[]): boolean {
  if (!pdsUrl) return false;
  let url: URL;
  try {
    url = new URL(pdsUrl);
  } catch {
    return false;
  }
  const loopback = url.hostname === "localhost" || url.hostname === "127.0.0.1";
  if (url.protocol !== "https:" && !(loopback && url.protocol === "http:")) {
    return false;
  }
  const host = url.hostname.toLowerCase();
  return supportedHosts.some((supported) => supported.trim().toLowerCase() === host);
}

/**
 * The URI of a record in an author's repo inside a space
 * (`at:space/<authority>/<type>/<skey>/<author>/<collection>/<rkey>`), as the
 * PDS reports it from `com.atproto.space.putRecord`. Known before the write,
 * so a gated post's `encryptedBody.keyRef` can be its own URI.
 */
export function spaceRecordUri(spaceUri: string, authorDid: string, collection: string, rkey: string): string {
  return SpaceRef.parse(spaceUri)
    .recordUri(authorDid as `did:${string}:${string}`, collection as `${string}.${string}.${string}`, rkey)
    .toString();
}
