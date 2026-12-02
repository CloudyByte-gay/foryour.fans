import { requestLocalLock, type RuntimeLock } from "@atproto/oauth-client";
import type { OAuthSession } from "@atproto/oauth-client-node";
import {
  NodeOAuthClient,
  type NodeSavedSessionStore,
  type NodeSavedStateStore,
} from "@atproto/oauth-client-node";
import { JoseKey } from "@atproto/jwk-jose";
import { buildAtprotoLoopbackClientMetadata } from "@atproto/oauth-types";
import type { OAuthClientMetadataInput } from "@atproto/oauth-types";

/**
 * The scope every login requests. Passed explicitly at authorize time, so
 * additional scopes declared in client metadata (see `additionalScopes`) are
 * never requested from fans by accident.
 */
export const BASE_OAUTH_SCOPE = "atproto transition:generic";

/**
 * The minimal surface apps/api's auth routes actually call. Routes depend
 * on this interface, not the concrete NodeOAuthClient — the real client
 * satisfies it structurally, and tests inject a fake instead of hitting a
 * real PDS/authorization server, the same DI pattern the spec establishes
 * for ContentRepository/PaymentProvider in later phases.
 */
export interface OAuthClientLike {
  readonly clientMetadata: unknown;
  readonly jwks: unknown;
  authorize(handle: string, options?: { state?: string; signal?: AbortSignal; scope?: string }): Promise<URL>;
  callback(params: URLSearchParams): Promise<{ session: OAuthSession; state: string | null }>;
  /** Re-hydrates a durable AT OAuth grant so we can act on a DID's behalf outside their browser session — see packages/auth's Postgres-backed sessionStore. */
  restore(did: string): Promise<OAuthSession>;
}

/**
 * Everything OAuth-related (client_id/client-metadata document, jwks, and
 * the callback redirect_uri) is served from a single public origin under
 * `/api/*`, proxied through the Next.js app (see apps/web/next.config.mjs)
 * so browser cookies set on the OAuth callback are same-origin with the web
 * app rather than split across two ports/origins. In dev this is
 * `http://127.0.0.1:3000`; in production it's the site's real public URL.
 */
export interface AtprotoOAuthConfig {
  publicUrl: string;
  mode: "loopback" | "hosted";
  /** Required when mode === "hosted". PEM-encoded EC (P-256) private key used for private_key_jwt client auth. */
  privateKeyPem?: string;
  /**
   * Scopes declared in client metadata on top of BASE_OAUTH_SCOPE, so a
   * specific authorize call MAY request them (e.g. a creator's Spaces
   * re-consent with `creatorSpacesScope()`). Declaring is not requesting:
   * ordinary logins still ask for BASE_OAUTH_SCOPE only. Empty by default,
   * which leaves the metadata exactly as before.
   */
  additionalScopes?: readonly string[];
}

export interface CreateOAuthClientOptions {
  config: AtprotoOAuthConfig;
  stateStore: NodeSavedStateStore;
  sessionStore: NodeSavedSessionStore;
  /**
   * Serializes token refreshes per DID. Every process that restores the
   * same sessions (API replicas, the Spaces sync worker, migration jobs)
   * must share one lock, or two concurrent refreshes spend the same
   * single-use refresh token and the grant is revoked: pass
   * `createRedisRequestLock(redis, { keyPrefix: OAUTH_REFRESH_LOCK_PREFIX })`.
   * Defaults to `requestLocalLock`, correct only for a lone process.
   */
  requestLock?: RuntimeLock;
}

/** Redis key prefix for the shared OAuth refresh lock. */
export const OAUTH_REFRESH_LOCK_PREFIX = "atproto:oauth:refresh-lock:";

export function oauthCallbackRedirectUri(publicUrl: string): string {
  return `${publicUrl}/api/auth/atproto/callback`;
}

export function oauthClientMetadataUrl(publicUrl: string): string {
  return `${publicUrl}/api/oauth/client-metadata.json`;
}

export function oauthJwksUri(publicUrl: string): string {
  return `${publicUrl}/api/oauth/jwks.json`;
}

export async function createOAuthClient({
  config,
  stateStore,
  sessionStore,
  requestLock = requestLocalLock,
}: CreateOAuthClientOptions): Promise<NodeOAuthClient> {
  const redirectUri = oauthCallbackRedirectUri(config.publicUrl);
  const scope = [BASE_OAUTH_SCOPE, ...(config.additionalScopes ?? [])].join(" ");

  if (config.mode === "loopback") {
    // No keyset: the loopback client is a public/native client
    // (token_endpoint_auth_method: "none"), per the atproto OAuth spec's
    // dev-only localhost client_id convention — see prompts/full.md and
    // docs/architecture.md for why this must never be used in production.
    return new NodeOAuthClient({
      clientMetadata: buildAtprotoLoopbackClientMetadata({
        scope,
        redirect_uris: [redirectUri],
      }),
      stateStore,
      sessionStore,
      requestLock,
    });
  }

  if (!config.privateKeyPem) {
    throw new Error("privateKeyPem is required when AtprotoOAuthConfig.mode is 'hosted'");
  }

  const keyset = [await JoseKey.fromImportable(config.privateKeyPem, "key1")];

  const clientMetadata: OAuthClientMetadataInput = {
    client_id: oauthClientMetadataUrl(config.publicUrl),
    client_name: "foryour.fans",
    client_uri: config.publicUrl,
    redirect_uris: [redirectUri],
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    scope,
    token_endpoint_auth_method: "private_key_jwt",
    token_endpoint_auth_signing_alg: "ES256",
    jwks_uri: oauthJwksUri(config.publicUrl),
    dpop_bound_access_tokens: true,
    application_type: "web",
  };

  return new NodeOAuthClient({
    clientMetadata,
    keyset,
    stateStore,
    sessionStore,
    requestLock,
  });
}
