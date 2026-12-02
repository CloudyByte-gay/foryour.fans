# Spaces implementation (steps 02–05)

Written **2026-12-01**. Status: **built, disabled by default, refused in production.**
Step 03 can store new gated text posts and their media in a space behind a
second flag, and a separate sync worker reconciles our index with those
spaces; no existing content was migrated. Read with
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

The waiver covered step 02. On the same day the owner extended it to step 03
under the same three conditions (still off, still refused in production, no
migration), in this order: Lexicon toolchain, then schema plus encrypted
text-post storage, then media, then the sync worker. Steps 04–05 still need
their own decision, and production still needs every gate in the readiness
review.

On 2026-12-02 the owner extended it to step 04 (migration), same conditions.
Step 04 is tracked in [the migration rehearsal report](./spaces-migration-rehearsal.md).
The OAuth refresh-lock blocker listed below is fixed by step 04a (#47).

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

Step 03 additions are in [Step 03: gated text posts in spaces](#step-03-gated-text-posts-in-spaces).

## Pinned versions

| Package | Version | Used for |
|---|---|---|
| Proposal 0016 | commit `9624615` | Contract |
| `@atproto/pds` | `0.6.1` | Reference behaviour (source-read, not run) |
| `@atproto/syntax` | `0.8.0` | `SpaceRef` |
| `@atproto/oauth-scopes` | `0.6.0` | `SpacePermission` |
| `@atproto/xrpc-server` | `0.13.20` | `verifyJwt` |
| `@atproto/crypto` | `0.5.9` | Test keypairs only |

Step 03 added `@atproto/lex@0.8.0` and `@atproto/lex-space@0.1.0` to
`packages/atproto`, and moved `packages/lexicons` to `@atproto/lex` 0.8 (PR
#42), because 0.3.8 cannot build a `"type":"space"` Lexicon. `@atproto/api`
0.20 stays for everything else. No OAuth client upgrade was needed:
`OAuthSession` already satisfies lex's `AccountAgent` (did + fetchHandler).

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

## Step 03: gated text posts in spaces

| Piece | Where | What it does |
|---|---|---|
| Space type | `packages/lexicons/lexicons/fans/foryour/audience.json`, `NSID.audience` | `fans.foryour.audience`, key `tid`, collections `fans.foryour.post` and `fans.foryour.media`. Additive; existing schema CIDs unchanged. Authority artifact regenerated with the **dev** key, as before (production key rotation is the existing DNS-cutover step). Same `foryour.fans` authority, so no new DNS record. |
| Space store | `packages/atproto/src/spaceStore.ts` | `AudienceSpaceStore` and `createLexAudienceSpaceStore(getAgent)`: create a managedspace space with a caller-minted TID skey (idempotent on `SpaceAlreadyExists`), put and delete records in the creator's own repo in it |
| Record URIs | `spaceRecordUri()` in `spaces.ts` | `at:space/<authority>/<type>/<skey>/<author>/<collection>/<rkey>`, known before the write |
| Repository | `packages/content/src/atprotoSpacesRepository.ts` | Extends `CreatorOwnedContentRepository`; overrides only the gated publish and retract hooks |
| Flag | `ATPROTO_SPACES_CONTENT_ENABLED` | Requires `ATPROTO_SPACES_ENABLED` (refused in production), `CREATOR_OWNED_PDS_ENABLED` and `CONTENT_KEY_WRAP_SECRET`. Since step 06a it no longer requires the public-repo `CREATOR_OWNED_GATED_CONTENT_ENABLED` |

How a gated post is stored, for a creator in `ATPROTO_SPACES_CREATOR_DIDS`
whose PDS host is in `ATPROTO_SPACES_SUPPORTED_HOSTS`:

1. Find the ACTIVE `AudienceSpace` for the audience (subscribers, or the
   post's minimum tier). If none, mint a TID, create the space on the
   creator's PDS with `managedspace.policy { managingApp }`, then insert the
   row. PDS first: a failure in between leaves only an empty, unmapped space.
2. Encrypt the body exactly as the creator-owned path does (AES-256-GCM,
   per-post key, wrapped into `ContentKey`). The PDS host can read space
   records, so plaintext never goes there; the space is a second gate, not
   a replacement for the key grant.
3. `putRecord` a `fans.foryour.post` into the space with `text: ""` and
   `encryptedBody.keyRef` = the record's own space URI (= `ContentKey.subjectUri`).
4. No `fans.foryour.accessPolicy` is written to the public repo: it would
   reveal that a gated post exists. `Post.accessPolicyUri` and
   `ContentKey.accessPolicyUri` hold the space URI, so the key-grant response
   tells a fan's client which space to open.

Creators not routed to a space (outside the cohort, on an unprobed host, or
with a migration in progress or rolled back; see step 04c) keep their gated
posts private in Postgres. Until step 04c they took the public-repo gated
path instead, which published ciphertext to the public network. Edits
retract the old space record and write a new one with a fresh key; moving to
PUBLIC retracts it from the space; deleting retracts it.

Evidence: `packages/content/src/atprotoSpacesRepository.test.ts` (9 tests,
in-memory store) and five new live checks in `test:spaces-live` (12/12 pass
against PDS 0.6.1): the repository creates the space through the real store,
an active subscriber reads the record through our `checkAccess` and decrypts
it with the stored key, a non-subscriber is denied, nothing appears in the
creator's public repo, and delete removes it from the space.

### Media (step 03b)

Attachments on a cohort creator's gated post go into the same space as the post:

1. Read the asset's bytes from app object storage (`S3ObjectStorage.getObjectBytes`).
2. Encrypt them with a fresh per-media AES-256-GCM key.
3. Upload the ciphertext with `com.atproto.repo.uploadBlob`; spaces have no upload method of their own.
4. `putRecord` a `fans.foryour.media` record into the space. It carries the blob, the plaintext MIME type and size, and `encryption.keyRef` = its own space URI.
5. The post record lists the media URIs in `media` (an `at:space/...` URI passes the `at-uri` format).
6. In the post's transaction, record the key as a `ContentKey` (`subjectType: "media"`, `postId` null, `accessPolicyUri` = the space) and set `MediaAsset.sourceUri`, `sourceCid`, `pdsBlobCid` and `encrypted`.

**Blob privacy, from PDS 0.6.1 source and confirmed live:**
- Public `com.atproto.sync.getBlob` serves a blob only when a public record references it (`record_blob`).
- Space references are tracked in `space_record_blob` and served only by `com.atproto.space.getBlob`, after the access check.
- The live test asserts all three outcomes: the public endpoint returns `BlobNotFound`, a subscriber can fetch and decrypt the blob, and a non-subscriber is denied.

**Rules:**
- An asset already in the *same* space (attached to another live post) is reused, not re-uploaded.
- An asset already published for a *different* audience is refused (`PostMediaError`). Re-upload it for the new post.
- Retracting a post (edit, visibility change, delete) removes its media records unless another live post still uses them, and clears their keys and pointers. An edit therefore re-encrypts media with fresh keys.
- If the post record write fails, the media records this publish created are deleted.
- Assets over 5 MB minus the 16-byte tag are refused. `fans.foryour.media.blob` has `maxSize: 5000000`, so video mostly won't fit until the Lexicon changes or media is chunked.
- App object storage still holds the plaintext and still serves fans via signed URLs. Removing that copy is a migration decision, not part of this step.

Evidence: 7 more unit tests (16 in `atprotoSpacesRepository.test.ts`) and one more live check (13/13 against PDS 0.6.1).

### Sync worker (step 03c)

A separate process, like the Jetstream ingester: `pnpm --filter @foryour-fans/api start:space-sync`
(`dev:space-sync` in development; `--once` for one pass, `--full` to rebuild).
It exits at once unless `ATPROTO_SPACES_CONTENT_ENABLED`.

| Piece | Where | What it does |
|---|---|---|
| Puller | `packages/atproto/src/spacePuller.ts` | `SpaceRepoPuller` and `createLexSpaceRepoPuller`, over `SpaceReader.pullRepo` |
| Syncer | `packages/content/src/spaceSync.ts` | `AudienceSpaceSyncer`: stores the pull, applies changes to `Post` and `MediaAsset` |
| State | `SpaceRepoSync`, `SpaceRecordCopy` (migration `20261201230000_space_sync`) | Per space repo: head (`rev` + LtHash `state`), health. Per record: CID, tombstone, pending/applied |
| Entrypoint | `apps/api/src/spaceSync.ts` | Polls every `ATPROTO_SPACES_SYNC_INTERVAL_SECONDS` (300). Cohort creators on supported hosts only. Safe fetch (`@atproto-labs/fetch-node`, private and loopback addresses refused) |

**How a pass works**, for each ACTIVE audience space:
1. Read the creator's own repo in the space with the creator's OAuth session. The creator is the authority, so the PDS admits it without calling our `checkAccess`.
2. Pull with `pullRepo`. With a stored head it is incremental: every op is checked against the CIDs in `SpaceRecordCopy`, and the result against the repo's commit. With no head, or if the incremental pull fails, it is a full verified snapshot. An `empty` answer drops our copy.
3. In one transaction, store the new head and the record changes. The head update is guarded by the old `rev`, so a second worker that lost the race gives up its pass.
4. Apply each change once it is older than `ATPROTO_SPACES_SYNC_GRACE_SECONDS` (600). Publishing writes the PDS before the row, and an edit deletes the old record before moving the row, so acting sooner would race them.

**What a change does:**
| Change | Effect |
|---|---|
| Post record deleted, row still points at it | Row soft-deleted, its `ContentKey` dropped |
| Post record deleted after an edit or our own delete | Nothing (the row has moved on or is already deleted) |
| Media record deleted | Asset's `sourceUri`, `sourceCid`, `pdsBlobCid`, `encrypted` cleared; its key dropped |
| Record CID changed | `sourceCid` follows it |
| Post record with no row, key still held | Row recreated (visibility and tier from the space, media relinked) |
| Post record with no row and no key | Skipped (`no-content-key`): the key lives only in our database, so it can't be read |
| Media record with no asset | Skipped (`no-local-asset`): plaintext is keyed by a row we don't have |
| Unknown collection | Skipped (`unknown-collection`) |

A pull that throws changes nothing and counts a failure (`consecutiveFailures`, `lastError`). Transient failures never imply deletion. `--full` discards the heads and re-applies every record. That is the rebuild path for space posts; `rebuildFromPds` still reads only the public repo.

Evidence: 12 unit tests (`spaceSync.test.ts`, a fake puller that diffs through `lookup` like the real one) and one more live check (14/14 against PDS 0.6.1). The live check covers the first pull as a verified snapshot, an incremental pull from the stored head, and a delete by another client applied incrementally.

### Not done in step 03 yet

- ~~The worker shares creator OAuth sessions with the API, and token refresh only has an in-process lock.~~ Fixed in step 04a (#47): every entrypoint passes `createRedisRequestLock`.
- Polling only: no `notifySpaceUpdate` registration, so freshness is the poll interval.
- Only the creator's repo is synced. Fans never write into the space today.
- ~~`SpaceNotFound` or a deleted space is logged as a failed pull, not handled.~~ Handled in step 06c; see [Space lifecycle](#space-lifecycle-step-06c).
- The creator `space:` scope is only declared; a real creator session will get
  403 from the PDS until the re-consent flow (step 05) grants it. The live
  test uses a password session, which has full access.
- ~~No retry or cleanup for an orphaned empty space after a failed row insert.~~ Step 06c lists them and deletes empty ones on request.

## Step 05a: serving space posts to entitled viewers

Before step 05, nothing could show a space post's body. Postgres keeps
`text: ""` for it, and the web app has no decryption path, so subscribers
would have seen blank posts. The server now decrypts for viewers who pass
the entitlement check, the same key custody the key grant already relies on
(foryour.fans can decrypt what it wraps keys for; the readiness review's
threat model says so).

| Piece | What |
|---|---|
| `Post.spaceBodyCache` | Private cache of the space record's `encryptedBody` and CID. **Ciphertext only**: reading it needs the post's ContentKey, which needs `CONTENT_KEY_WRAP_SECRET`, so a database leak alone reveals no bodies. |
| Writers | Publish and edit (`AtprotoSpacesContentRepository`, in the same transaction as the row and key); migration copy (stored on the item and checked at verification as `body-cache`) and cutover; the sync worker when another client rewrites a record or a row is rebuilt. Cleared when a post leaves the space path (made public, rolled back, made private). |
| `SpacePostBodies.reveal` | Decrypts space posts for an already-entitled viewer. Called by `GET /posts/:id`, `GET /creators/:id/posts`, both feeds, the dashboard, and create/edit responses, always after `checkPostAccess` (locked stubs never reach it). |
| Unreadable | No cache, a cache for a different CID than the row's, no key, or a failed decrypt → `text: ""` with `bodyUnavailable: true`. The web app says "This post can't be shown right now", and the edit page refuses to start from an empty body (saving would overwrite the post). Never a fallback to anything public. |

Media is unchanged: app object storage still holds the plaintext and serves
it through `GET /media/:id/access`, which follows post entitlement.

## Step 05b: what creators see and approve

| Piece | What |
|---|---|
| `GET /creators/me/spaces` | Where the creator's subscriber-only posts are stored (`foryour-fans` or `your-account`, from persisted routing), whether private storage is offered to them (cohort and host, with the reason if not), whether their stored sign-in carries the `space:` permission (read from the grant's scope, without forcing a refresh), and how a move of existing posts stands, in creator terms: not started, copying (n of m), ready, switching, done, or needs attention (posts held back). No space URIs, DIDs or keys. |
| `POST /creators/me/spaces/consent` | Starts an authorization for `BASE_OAUTH_SCOPE` + `creatorSpacesScope()`, bound to the creator's DID. The intent is stored in Redis under the OAuth state, and the shared callback refuses (`wrong_account`) a grant completed by a different account. |
| Migration job | `checkSession` now also requires the stored grant to include the space permission, so an un-consented creator is skipped (`oauth-unavailable`) instead of failing mid-copy. |
| Web | A "Where your subscriber-only posts are stored" card on creator settings (`PrivateStoragePanel`, wording in `lib/spaces.ts`): who can read the posts, that foryour.fans holds the keys and decrypts for subscribers and moderation, what the host can see, that saved copies aren't recalled, the move's progress, and the permission button. Unavailable creators are told their posts stay private with foryour.fans; nothing suggests changing hosts. |
| Fence | A creator who tries to post while their content is fenced sees "Your posts are being moved to new storage right now. Try again in a minute." (503). |

Both routes exist only while `ATPROTO_SPACES_ENABLED`; with it off, the card doesn't render.

## Step 05c: copy audit (2026-12-02)

Every user-facing statement about where subscriber-only content lives, who
can read it and what revocation does was checked against the five claims
step 05 forbids:

1. content never leaves foryour.fans;
2. Spaces encrypts by itself;
3. downloaded content is revocable;
4. migration erases historical public records;
5. all creators are portable while some stay on legacy storage.

| Where | Finding | Change |
|---|---|---|
| `components/creator/PostArticle.tsx` | "This post is only on foryour.fans" is false for a space post, which is stored (encrypted) in the creator's account. | Now: "This post isn't published publicly or to Bluesky's network. Only people with access can see it." |
| `app/(marketing)/privacy/page.tsx` | Said nothing about where subscriber-only content is stored or who can read it. | New "Subscriber-only content" section: private database by default; with private storage, encrypted by foryour.fans in the creator's account, keys held by foryour.fans, what the host can see, readable by foryour.fans for serving and moderation, saved copies not recalled. |
| `docs/final-architecture.md` Diagram 4 | Described a grant-only design where "ciphertext never leaves the PDS". | Redrawn as built: authoritative encrypted copy in the space, private ciphertext cache and key custody at foryour.fans, other apps get ciphertext and need our key grant. |
| `lib/post.ts` `PUBLIC_POST_WARNING`, About page, home page, Hero | "Subscriber-only content is never published as a public record": true wherever users are. Space records aren't public, and the creator-owned public-repo gated path (which does publish ciphertext) is refused in production by `config/env.ts` (Phase 15). Since 04c the Spaces repository no longer falls back to it. | None. |
| `components/creator/PrivateStoragePanel.tsx`, `lib/spaces.ts` (05b) | Written to these rules: who holds keys, what the host sees, saved copies aren't recalled, no prompt to change hosts, unsupported creators stay private with foryour.fans. | — |
| `docs/creator-owned-pds.md`, `docs/atproto-spaces.md`, `docs/architecture.md` | "Revocable" there refers to grant records and future access; the docs already say copies already replicated or downloaded can't be erased. | None. |

## Step 05d: verification

- **Security matrix** (`apps/api/test/spacesVerification.test.ts`): read path
  and key grant agree for every actor; public surfaces never carry a body;
  missing mappings fail closed. Found and fixed: the key grant refused
  `at:space/` URIs.
- **Browser:** the e2e API (`apps/api/test/e2e/fakeServer.ts`) writes every
  gated post through the Spaces path; all 41 Playwright tests pass, including
  `e2e/subscriber-spaces.spec.ts`.
- **Metrics:** `spaces_post_bodies_total{outcome}`, `spaces_fence_refusals_total`,
  `spaces_checkaccess_decisions_total{decision,reason}`. Labels are fixed
  sets, never identifiers.
- **Measured:** the read path's cost, in-process (see the readiness review's
  step 05 evidence).
- **Canary and decision:** [canary runbook](./spaces-canary-runbook.md);
  production stays **DEFER** with the gaps listed in
  [the readiness review](./spaces-production-readiness.md#decision).

## Space lifecycle (step 06c)

`SpaceLifecycle` (packages/content `spaceLifecycle.ts`) checks each ACTIVE
audience space with `getSpace`, through the creator's session, at the start of
every sync worker pass. It records the answer on the row (`lifecycleIssue`,
`lifecycleIssueSince`, `lifecycleCheckedAt`).

| PDS answer | What we do |
|---|---|
| managedspace naming us, unpublished | `ok`; any open issue is cleared |
| `SpaceDeleted` | Recorded. If it is still the answer after `ATPROTO_SPACES_DELETE_CONFIRM_SECONDS` (default 1 h), we drop our copy (below) |
| `SpaceNotFound` | Flagged only. Never dropped automatically |
| Another `managingApp`, a published policy, or another policy type | Flagged as `policy-drift` / `policy-type`. The creator may mean it |
| Anything else (network, 5xx) | Nothing changes but `lifecycleCheckedAt` |

**Dropping our copy** follows the sync worker's rule for a deleted record,
in one transaction:
- the space's posts are soft-deleted and their body cache cleared;
- the post and media keys are deleted;
- media space pointers are cleared;
- sync state is removed;
- the space becomes `DELETED`.

`DELETED` frees the audience slot, so the next gated post gets a new space.
`checkAccess` denies the old URI, even to the creator. Rows are soft-deleted,
not erased, and app object storage is untouched.

**Live finding (PDS 0.6.1):** after `deleteSpace`, `getSpace` answers
`SpaceNotFound`, not `SpaceDeleted`. `SpaceDeleted` only comes from a
notification registration (`authorizeSpaceSync` with a notify endpoint),
which we don't make yet (gap 5). `SpaceNotFound` is also what a creator who
moved PDS without their spaces would get. So on this PDS a deletion is
flagged, and an operator drops the copy after checking:

```sh
pnpm --filter @foryour-fans/api spaces:lifecycle --creators did:plc:...   # report + orphans
... --confirm-deleted at:space/... [--execute]   # re-check, then drop our copy
... --restore-policy at:space/... [--execute]    # put back managedspace naming us
... --delete-orphans [--execute]                 # delete orphans never written to
```

Every repair is a dry run without `--execute`. `--restore-policy` on a
`policy-type` space replaces that policy, so its state (e.g. a member list)
is lost.

**Orphans:** a space created on the PDS whose row insert then failed.
`listSpaces` (filtered to the creator and our space type) finds them. Only
those where the creator has no repo, meaning nothing was ever written, are
deleted.

**Tested:**
- unit, against the fakes (`spaceLifecycle.test.ts`, 12 tests);
- live, on PDS 0.6.1: inspect, drift and restore, orphan emptiness, and delete → not-found → confirm → drop;
- `checkAccess` denying a DELETED space.

**Not verified:** that the creator's OAuth `space:` grant (`read` plus
`manage` create/update/delete) satisfies `getSpace` and `listSpaces` on a
real OAuth session. The live suite uses a password session. Reading the PDS
source, OAuth goes through `assertSpace`, which these grants cover.

**Not built:** retirement (deleting retained snapshots and legacy copies), and
alerting on open lifecycle issues beyond the worker's warn log.

## Not done in step 02 (blockers for step 03 and production)

- **Live checks still missing:**
  - the creator `space:` scope at a real OAuth authorization;
  - a fan's OAuth-session delegation;
  - a second independent PDS instance and a third-party beta host;
  - expiry and push revocation timing.
- ~~No space creation~~ Step 03 creates spaces on first gated post. Still no
  lifecycle handling (`SpaceDeleted`, policy drift). Built in step 06c.
- ~~No space-type Lexicon~~ Added in step 03.
- ~~Unused flags~~ Step 03 uses the cohort and supported hosts to route storage.
- **No push revocation.** `notifyCredentialsRevoked` is not sent, so revocation
  relies on the ≤10 min credential lifetime.
- **SSRF.** DID resolution uses `@atproto/identity` defaults and only for
  cohort creators with mapped spaces. A `did:web` creator in the cohort could
  still point us at an internal host. The step 03c sync worker's reader uses
  `safeFetchWrap`; the `checkAccess` signing-key resolver still does not.
