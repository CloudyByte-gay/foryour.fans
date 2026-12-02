# Spaces implementation (step 02: protocol boundary and access)

Written **2026-12-01**. Status: **built, disabled by default, refused in production.**
No content is stored in spaces yet and nothing was migrated. Read with
[the readiness review](./spaces-production-readiness.md) and
[the design](./atproto-spaces.md).

## Gate waiver

Step 01 recorded prerequisite **DEFER**. Two gaps were still open, and neither
can be closed from the codebase: no upstream security review, and no host
policy on adult content in spaces. The project owner chose on 2026-12-01 to
build step 02 anyway, on these conditions:

- the integration stays off (`ATPROTO_SPACES_ENABLED=false`);
- it is refused under `NODE_ENV=production`;
- no content moves.

The waiver covers step 02 only. Steps 03–05 still need their own decision, and
production still needs every gate in the readiness review.

## What exists

| Piece | Where | What it does |
|---|---|---|
| Protocol boundary | `packages/atproto/src/spaces.ts` | Space URIs (`SpaceRef`), the creator `space:` OAuth scope (`SpacePermission`), `checkAccess` service-auth verification (`verifyJwt`), supported-host check |
| Audience mapping | `AudienceSpace` table, migration `20261201220000_audience_spaces` | The trusted space URI → creator + audience mapping |
| Shared entitlement | `packages/subscriptions/src/entitlements.ts` (`evaluateEntitlement`) | One decision with reasons, used by `canAccess`, `KeyGrantService` and `checkAccess` |
| Space access policy | `packages/subscriptions/src/spaceAccess.ts` | `evaluateSpaceAccess`, `registerAudienceSpace`, `isKnownSpaceAuthority` |
| Managing-app endpoint | `apps/api/src/routes/spaces.ts` | `GET /xrpc/com.atproto.managedspace.checkAccess`, registered only when enabled |
| Config | `apps/api/src/config/env.ts`, `.env.example`, k8s/compose | Flag, managing app, client allowlist, supported hosts, cohort |
| OAuth | `packages/atproto/src/oauthClient.ts` | `additionalScopes` declares the creator scope; logins request `BASE_OAUTH_SCOPE` explicitly |

`AtprotoSpacesContentRepository` is still an unwired stub. Storing and syncing
content is step 03.

## Pinned versions

| Package | Version | Used for |
|---|---|---|
| Proposal 0016 | commit `9624615` | Contract |
| `@atproto/pds` | `0.6.1` | Reference behaviour (source-read, not run) |
| `@atproto/syntax` | `0.8.0` | `SpaceRef` |
| `@atproto/oauth-scopes` | `0.6.0` | `SpacePermission` |
| `@atproto/xrpc-server` | `0.13.20` | `verifyJwt` |
| `@atproto/crypto` | `0.5.9` | Test keypairs only |

`@atproto/lex-space@0.1.0` was reviewed, not installed. Step 03 needs it for
`SpaceClient`/`SpaceReader`. It requires `@atproto/lex` 0.8 and
`lex-client` 0.7, a large jump from this repo's `@atproto/api` 0.20.

These packages were published on 2026-11-30, inside pnpm's minimum-release-age
window. pnpm added each exact version to `minimumReleaseAgeExclude` in
`pnpm-workspace.yaml`. Drop those entries once the versions age past the window.

## `checkAccess` contract as implemented

The space host (the creator's PDS) calls our endpoint when it mints a space
credential and on every write notification.

1. **Service auth.** `Authorization: Bearer <jwt>`. Before any key resolution
   we take the unverified `iss` and require all of these:
   - it is a bare DID (no `#fragment`);
   - it is in `ATPROTO_SPACES_CREATOR_DIDS`;
   - it is the authority of at least one ACTIVE `AudienceSpace`.

   Only then does `verifyJwt` resolve the DID's `#atproto` key and check the
   signature, `aud` = `ATPROTO_SPACES_MANAGING_APP` (exact `did#serviceId`),
   `lxm` = `com.atproto.managedspace.checkAccess`, and `exp`. The `jti` is
   required and recorded in Redis (`SET NX`) until expiry, so a replay is
   rejected. Any failure returns 401 with an XRPC error.
2. **Params.** `space` (required), `repo`, `clientId`. A missing `space` → 400.
3. **Decision** (`evaluateSpaceAccess`). Each of these denies:
   - `iss` ≠ the space URI's authority;
   - the URI is not one of our mappings, or the mapping's creator DID differs;
   - the space is RETIRED;
   - the mapping names a different managing app.

   After that:
   - **No `repo`:** deny. The PDS omits it for anonymous reads.
   - **`repo` = authority:** read and write.
   - **Fans:** `write` is always false. `read` needs a `clientId` in the
     allowlist (`ATPROTO_SPACES_ALLOWED_CLIENT_IDS`, default: this
     deployment's hosted client id), then `evaluateEntitlement`. The audience
     comes from the mapping, never from the request.
4. **Response.** 200 `{ read, write }`, `cache-control: no-store`. Logs carry
   only the decision and reason, never DIDs or space URIs. The request logger
   already drops query strings.

Unknown, malformed or foreign-type space URIs get 200 `{false, false}` rather
than an error.

## Entitlement decisions (consolidated)

`evaluateEntitlement` is now the one decision behind API reads
(`checkPostAccess` → `canAccess`), key grants and `checkAccess`.

| Case | Result |
|---|---|
| Viewer is the creator | Allow, whatever the creator's platform status |
| Creator SUSPENDED | Deny (`creator-inactive`) |
| Fan blocked by the creator (`CreatorBlock`) | Deny (`blocked-by-creator`). **New:** before this change a blocked fan with a paid subscription could still read gated posts |
| PENDING / PAST_DUE / CANCELED / EXPIRED | Deny, each with its own reason |
| ACTIVE past `currentPeriodEnd` | Deny (`subscription-lapsed`) |
| Several rows for one creator | The newest ACTIVE row wins, otherwise the newest row. **Changed for key grants:** they used the newest row of any status |
| Subscription tier or required tier owned by another creator, or missing | Deny (`unknown-tier`) |
| Deactivated tier | Still counts (grandfathering) |
| Tier hierarchy | Subscriber `sortOrder` ≥ required `sortOrder` |
| `User.status = RESTRICTED` | Does not affect reading (unchanged) |
| Viewer age gate | None exists in the codebase; adult content is gated by creator verification |

`KeyGrantService` keeps its public reasons. An unknown DID still reports
`no-subscription`.

## Audience mapping

- One SUBSCRIBERS space per creator, plus one TIER space per minimum tier.
  Partial unique indexes enforce one ACTIVE space per audience. A check
  constraint ties `audience = TIER` to a non-null `minimumTierId`.
- `skey` is a fresh TID. It is independent of tier names, prices, order and
  subscribers.
- Authority is always the creator DID. `managingApp` is stored per space.
- The tier FK is `RESTRICT`, and spaces cascade with the creator. Spaces are
  retired, never deleted, so a stale URI resolves to a deny.
- Tier reordering needs no remapping: spaces reference tier ids, and the
  decision reads current `sortOrder`. Credentials already issued keep their
  ≤10 min lifetime.

## OAuth and delegation

- **Creator scope:** `creatorSpacesScope()` gives read/create/update/delete
  plus manage create/update/delete on `fans.foryour.audience` spaces with
  authority `self`.
- **Fans:** request no `space:` scope.
- **When enabled,** the scope is declared in client metadata. Logins still
  request `atproto transition:generic` only, so the flag changes no one's
  consent. **Still needed:** the creator re-consent flow (an authorize call
  with `BASE_OAUTH_SCOPE + creatorSpacesScope()` and UI) is step 05.
- **Delegation and recovery.** We never hold creator signing keys. The
  creator's PDS signs service auth, and the creator can remove us by changing
  the policy's `managingApp` or deleting the space. Content-key recovery is the
  passphrase export ([creator key recovery](./creator-key-recovery.md)).

## Live evidence (2026-12-01)

`apps/api/test/live/spaces-pds.live.ts` (`pnpm --filter @foryour-fans/api test:spaces-live`)
runs our real `buildApp`, route and `createSigningKeyResolver` against a real
`@atproto/pds@0.6.1`. That PDS comes from `@atproto/dev-env@0.7.29` with an
in-process PLC and synthetic accounts, and our app sits behind an HTTPS proxy.
The creator creates a managedspace with `@atproto/lex-space@0.1.0` and writes
a record. All 7 checks pass.

| Observed | Result |
|---|---|
| PDS → `checkAccess` service auth | `iss` = authority DID, `aud` = exact `did#serviceId`, `lxm` = checkAccess, `jti` present, 60 s expiry. Verified by our real code |
| Creator's own writes | No `checkAccess` call (authority short-circuit) |
| Fan via an attested client in our allowlist | `clientId` forwarded; read admitted, records synced |
| Same fan, unattested client | No `clientId` sent → we deny → `SpaceNotFound` |
| Non-subscriber via our client | Denied |
| Subscription canceled | Denied at the next credential mint |
| Public `repo.listRecords` for the space collection | Empty |

Findings that shape step 03:

- **Client attestation is required for our design.** The PDS forwards
  `clientId` only when the reader attests with a confidential client (metadata
  plus JWKS fetched over https). Our hosted OAuth client qualifies; loopback
  dev mode cannot attest. A password or app-password session never sends one,
  so fans reading with other apps are denied unless allowlisted.
- **The PDS refuses** plain-http and loopback client metadata, and plain-http
  managing-app endpoints. Local tests need `*.localtest.me` and a throwaway cert.
- **Fans need no `space:` scope** to obtain a delegation token with a full
  session. Not yet checked: whether a fan's OAuth session (scope
  `atproto transition:generic`) can mint one, or which scope it needs.

The test dependencies (`@atproto/dev-env` and the AppView/Ozone stack behind
it) are apps/api devDependencies only. `better-sqlite3` is allowed to build in
`pnpm-workspace.yaml`; `sharp` and `protobufjs` builds are denied. The API
Docker build stage installs them, and `pnpm prune --prod` removes them from
the final image.

## Not done in step 02 (blockers for step 03 and production)

- **Live checks still missing:**
  - the creator `space:` scope at a real OAuth authorization;
  - a fan's OAuth-session delegation;
  - a second independent PDS instance and a third-party beta host;
  - expiry and push revocation timing.
- **No space creation on the creator's PDS.** `SpaceClient.createSpace` with
  `managedspace.policy` is not implemented, and there is no lifecycle handling
  (`SpaceDeleted`, policy drift).
  - `registerAudienceSpace` writes only our side of the mapping.
- The `fans.foryour.audience` space-type Lexicon is not written, and the
  type's record collections are not declared. Both are needed before it can
  be added to the NSID map and republished by the Lexicon authority.
- **Unused flags.** The supported-host check and the cohort's role in
  provisioning have nothing to gate yet. Only the cohort gates `checkAccess`.
- **No push revocation.** `notifyCredentialsRevoked` is not sent, so revocation
  relies on the ≤10 min credential lifetime.
- **SSRF.** DID resolution uses `@atproto/identity` defaults and only for
  cohort creators with mapped spaces. A `did:web` creator in the cohort could
  still point us at an internal host. Add a safe fetch (e.g.
  `@atproto-labs/fetch-node`) when step 03 adds the lex-space reader.
