# Spaces production readiness (step 01)

Reviewed **2026-12-01**, the day after the Spaces public beta was announced.
Documentation only: nothing was installed, implemented, enabled or deployed.
No live Spaces PDS or credential flow was tested. Every protocol detail below
is **documented** (read from an upstream source), not **live-tested**. Items
marked **assumed** are inferences.

**Prerequisite (steps 02–05): DEFER, narrowly.** The beta closes the alpha blocker.
A source review of the reference PDS (below) closed two of the four original
gaps. Two remain, and they keep this at DEFER (see [Decision](#decision)).
**Production: DEFER.** None of the staging, rehearsal, revocation, portability or
product gates has evidence yet.

## Sources

| Source | Date / pin | Used for |
|---|---|---|
| [Spaces public beta announcement](https://atproto.com/blog/the-spaces-public-beta-is-now-live) | 2026-12-01 | Status, participating hosts |
| [Proposal 0016 README](https://github.com/bluesky-social/proposals/blob/main/0016-permissioned-data/README.md) | commit `9624615ac48b9c77ee1a37967e3dc8c13865dfc9` ("0016: Beta release (#147)", 2026-12-01) | Normative detail: policies, XRPC, credentials, migration, moderation. Read in full, verbatim |
| [Space spec page](https://atproto.com/specs/space) | 2026-12-01 | Stub that defers to proposal 0016 |
| [Spaces guide](https://atproto.com/guides/spaces), [data](https://atproto.com/guides/spaces-data), [sync](https://atproto.com/guides/space-sync), [permissions](https://atproto.com/guides/permission-requests), [moderation](https://atproto.com/guides/moderating-spaces) | 2026-12-01 | SDK usage, scopes, moderation guidance |
| [Space sync blog](https://atproto.com/blog/space-sync) | 2026-11-06 | `jetstream-spaces`, backend-only stream |
| [`@atproto/lex-space` README](https://github.com/bluesky-social/atproto/tree/main/packages/lex/lex-space) | `main` on 2026-12-01 (not pinned) | Client and sync-service API, errors, limitations |
| [Atmosphere Groups spec](https://www.atmospheregroups.org/spec/) | commit `0885261`, 2026-11-27 | Evaluated, then rejected for gating (below) |
| [Bluesky Community Guidelines](https://bsky.social/about/support/community-guidelines) (2025-09-19), [ToS](https://bsky.social/about/support/tos) (2025-08-14) | as dated | Provider fit |
| Superseded: [alpha announcement](https://atproto.com/blog/atproto-spaces-alpha), [Oct 14 devex update](https://atproto.com/blog/devex-goals-for-spaces) | 2026-08-20, 2026-10-14 | Basis of the [Oct 31 design](./atproto-spaces.md) |

### Versions published to npm (checked 2026-12-01)

| Package | Version | Published | Notes |
|---|---|---|---|
| `@atproto/lex-space` | `0.1.0` (`latest`) | 2026-11-30 | First non-alpha release. The `alpha` tag still points at `0.0.0-spaces-alpha-20261124235736`; do not use it |
| `@atproto/lex` | `0.8.0` | 2026-11-30 | |
| `@atproto/pds` | `0.6.1` | 2026-12-01 | Minor bump from `0.5.70` the same day as the beta; assumed to be the Spaces-enabled line |

Go SDK support is in `indigo`. Also relevant: `jetstream-spaces` (Go service) and
the `@bsky/jetstream` client's `mode: 'spaces'`. Their versions are not pinned
here; pin them in step 02. Expect breaking changes during the beta.

## What the beta establishes

- **Status.** Proposal 0016 says the beta is "intended for production use but has
  seen limited deployment". It is enabled on Bluesky, Eurosky, Blacksky, Northsky
  and Self Hosted Social, and on over 1,300 PDS hosts within 24 hours. The alpha
  warning ("you absolutely should not run production code against it") is gone.
- **Our design fits `managedspace`.** `com.atproto.managedspace.policy` has
  `managingApp` (required, a `did#serviceId`) and `publishPolicy` (default
  false). The authority calls the managing app's `checkAccess` query with
  service auth. The call carries the space, `repo` (the account being checked)
  and the attested `client_id` when available. It returns `read` and `write` as
  independent values. The proposal gives "paid subscriptions" and "a paid
  newsletter that subscribers may read but only the authority writes to" as
  examples. This matches the design: creator DID as authority, foryour.fans as
  managing app, read-only subscribers.
- **Membership is all-or-nothing per space.** "Read access is all-or-nothing at
  the space boundary". This confirms one space per tier audience.
- **No confidentiality.** Space data is "not end-to-end encrypted". Repos use
  HMACs, not signatures, so leaked data carries no proof of authorship. The
  KEM is "not post-quantum secure". Application-layer encryption inside spaces
  stays required.
- **Credentials and revocation.**
  - Delegation tokens last 60 s and are single-use.
  - Space credentials last 10 min by default (60 max) and are bound to the app's
    P-256 key (`cnf.kid`, RFC 9421 request signatures).
  - "Short expiration is the primary revocation mechanism". The authority can
    optionally send `com.atproto.space.notifyCredentialsRevoked` by `jti`, and
    hosts keep each revocation for at least 60 min.
  - `checkAccess` runs when a credential is minted. A lapsed subscription
    therefore loses access at the next `authorizeSpaceSync`, unless we push
    revocation sooner.
- **Sync.** There is no relay or firehose; each space is its own sync boundary.
  - Records always come from the writer's PDS. Notifications only say a repo
    changed.
  - `jetstream-spaces` provides a backend-only, replay-then-live stream with a
    `space` field. It leaves viewer access to the app and syncs blob references
    only.
  - Account lifecycle events still come from public Jetstream.
- **Blobs.** Stored on the author's repo host and fetched with
  `com.atproto.space.getBlob` using OAuth or a space credential. STAR repo
  archives exclude blobs.
- **Migration.** Repos are exported with `getRepo` and re-imported with
  `importRepo`. The authority's space metadata uses `exportSpaceMeta` and
  `importSpaceMeta`. The new host reserves its own KEM key. "Credential
  revocations… are not carried over on migration."
- **Moderation.** Each host moderates what it hosts and serves. PDS hosts may run
  baseline automated scans for illegal material. Taking down an authority
  suspends its spaces; it does not delete them. "Credentials already issued
  remain valid until they expire."

## Atmosphere Groups: not adopted for gating

[Atmosphere Groups](https://www.atmospheregroups.org/) (beta, adopted by Grain)
is a role-based group standard built on Spaces. Its `org.atgrp.policy` is a peer
of the baseline policies that "is not expected to operate on most PDSes". It
needs a dedicated group host, and the spec says nothing about payments.

Using it for paid content would move authority from the creator's own PDS to a
group host and limit portability. **Decision:** paid gating uses
`managedspace`. Groups remain an option for a future, separate fan-community
feature (forums, chat).

## Reference PDS source review (2026-12-01)

I read the published npm tarballs `@atproto/pds@0.6.1` (compiled `dist/` and
`CHANGELOG.md`, from atproto PR #6031, commit `209184e`) and
`@atproto/api@0.32.11`. Nothing was run or installed in the project. These
findings are **source-level**, not live-tested; step 03 must confirm them
against a running PDS.

**`checkAccess` contract (closes original gap 2).** The generated lexicon
types define it as a query:

```ts
// com.atproto.managedspace.checkAccess (query)
QueryParams  = { space: string; repo?: string; clientId?: string }  // clientId: "OAuth client ID of the requesting app, if attested"
OutputSchema = { read: boolean; write: boolean }
// com.atproto.managedspace.policy
{ managingApp: string /* did#serviceId */; publishPolicy: boolean }
```

How the PDS calls it, from `dist/space-policy/manager.js`
(`authorizeRepo` / `checkAccess`):

- **Authentication.** The PDS sends service auth with `iss` set to the space
  authority (the creator's DID) and `lxm` set to
  `com.atproto.managedspace.checkAccess`, addressed to the `managingApp`
  service. Our endpoint must verify all three. It must also confirm that `iss`
  is the authority of the `space` URI and that the space maps to one of our
  audiences.
- **No caching.** The PDS asks again for every credential mint
  (`authorizeSpaceSync`) and for every write notification
  (`notifyRepoUpdate`). Load scales with credential renewals: about one call
  per syncer per space every 10 minutes, plus one per write.
- **Fail closed on our outage.** If we don't answer within 10 s, or the answer
  fails validation, the PDS throws `UpstreamFailure`. It neither grants nor
  denies, so our outages block new credentials and never leak content.
- **`repo` may be absent.** This happens for anonymous reads made without a
  delegation token. **Our `checkAccess` must return `read: false` whenever
  `repo` is missing**, or anyone could mint a credential.
- **`clientId` is optional.** It is present only when the requester attests,
  and always absent for writes. `managedspace` ignores `allowedApps` (that
  check applies to `memberspace` only), so restricting which apps can read is
  our job. We can require an allowlisted `clientId` for reads. That answers
  the "allowed apps" threat below.
- **Writes.** The authority (the creator) is always authorized without
  consulting us. For fans we return `write: false`.

**Public blob endpoint (closes original gap 3).**

- `com.atproto.sync.getBlob` serves a CID only if `hasRecordsForBlob` finds it
  in the **public** `record_blob` table. Space references live in a separate
  `space_record_blob` table, so a blob referenced only by space records returns
  `BlobNotFound` publicly.
- `com.atproto.sync.listBlobs` also reads only `record_blob`.
- Caveat: blobs are stored per account by CID. If the same bytes were ever
  referenced from a public record, the blob becomes publicly fetchable.
  Per-post application encryption makes gated ciphertext unique, so this
  cannot happen to gated media. It is one more reason never to store plaintext
  gated media in spaces.

**Other confirmed details.**

- Space records are limited to 1 MiB.
- Blobs are uploaded with the ordinary `com.atproto.repo.uploadBlob`.
- Space writes are rate-limited separately (`space-write-hour`,
  `space-write-day`).
- Write notifications are retried for up to 24 h.
- Calls to syncers and managing apps go through SSRF protection.
- A taken-down or deactivated authority issues no credentials and lists no
  writers.

## Gaps that keep the prerequisite at DEFER

1. **No security review evidence.** Proposal 0016 has no audit or security-review
   statement, and no upstream review report was found. Needed: a published
   review, or a project-commissioned review of the credential, delegation and
   `checkAccess` paths before real data.
2. **Adult content in spaces is not addressed by host policies.** The Bluesky
   guidelines allow labelled, age-restricted adult content on Bluesky, but say
   nothing about third-party app data in spaces on bsky.social-hosted PDSes.
   The ToS describes proactive scanning. Needed: written confirmation from each
   target host, or a project-run or partner PDS.

Original gaps 2 (`checkAccess` contract) and 3 (public blob exposure) were
closed at source level by the review above.

## Gate status

| Gate | Status | Evidence / follow-up |
|---|---|---|
| Upstream production release | **Partly proven** | Beta "intended for production use", `lex-space 0.1.0`, live on major hosts. The spec page is still a stub and breaking changes are possible |
| Host compatibility | Unverified | Broad rollout claimed. No probes run on two PDS instances; delegation, blobs, export/import and account migration untested |
| Security | **Failed (no evidence)** | Gap 1. The project review of OAuth, service auth, proof binding, SSRF and private caches has not started |
| Paid access | Unverified (contract known) | `checkAccess` lexicon and PDS call semantics confirmed at source level. Must deny a missing `repo`. The project-side gaps below must be fixed first |
| Revocation | Unverified | Documented upper bound is 10 min (60 max) without push revocation. Revocations are lost on migration. Not measured |
| Portability | Unverified | Export/import documented. Creator key recovery/export does not exist in this project yet |
| Operations | Unverified | Known SDK limitation: `getRepo()`/`getBlob()` buffer whole responses in memory, which matters for video. Quotas unknown |
| Provider fit | **Failed (no evidence)** | Gap 2 |
| Rehearsal | Unverified | Steps 04–05 |
| Product rollout | Unverified | Project not yet in real paid operation |

### Project-side findings (repository, 2026-12-01)

- `AtprotoSpacesContentRepository` (`packages/content/src/atprotoSpacesRepository.ts`)
  is still a stub where every method throws. `ATPROTO_SPACES_ENABLED` is only
  mentioned in a `server.ts` comment; it is not parsed in `config/env.ts`.
- The OAuth scope is `atproto transition:generic`
  (`packages/atproto/src/oauthClient.ts`). It has no `space:` scopes. Creators
  will need re-consent with at least
  `space:<type>?manage=create&action=create,update,delete` for their audience
  space types. Fans need none if foryour.fans syncs as a member delegate:
  under `managedspace` the creator's authority admits the app's credential.
  Confirm this in step 02.
- `canAccess` (`packages/subscriptions/src/entitlements.ts`) still checks only
  `status: "ACTIVE"`, not `currentPeriodEnd`. `KeyGrantService` checks expiry
  (`keyGrants.ts:128`). This must be reconciled before `canAccess` backs
  `checkAccess`, or lapsed-but-unreconciled subscriptions would be issued
  credentials.
- `canAccess` also trusts `requiredTierId` without checking that the tier
  belongs to the creator. A `checkAccess` endpoint must resolve the audience
  from our trusted space mapping, never from caller input.

## Hosts

There is no selected initial host yet (gap 2). Candidates to contact:
Bluesky (bsky.social), Eurosky, Blacksky, Northsky and Self Hosted Social. A
self-run reference PDS (`@atproto/pds 0.6.1`) is the fallback for staging, and
possibly for creators who opt in. Record each host's adult-content policy,
blob and video limits, backup policy and account-migration support before
selecting it.

## Staging acceptance plan (for steps 02–05)

Run on at least **two** independent PDS instances (two reference PDS
deployments, then one third-party beta host), using synthetic accounts only.

**Proposed budgets** (from product needs and the documented credential
lifetimes; the next review confirms or adjusts them):

| Measure | Budget |
|---|---|
| Revocation after a subscription lapses or a fan is blocked, with push revocation | p99 ≤ 60 s |
| Revocation in the worst case, without push | ≤ credential lifetime. We mint 10-min credentials and never request longer |
| Private sync freshness (creator write → visible to an entitled fan) | p95 ≤ 30 s |
| `checkAccess` latency at the managing app | p99 ≤ 200 ms; fail closed on timeout |
| Private media first byte (image) | p95 ≤ 1.5 s |
| Availability | A Spaces outage degrades to "temporarily unavailable" for migrated content; never a public fallback |

**Tests:**

- **Access.**
  - Every subscription state denies except `ACTIVE` within the period:
    `PENDING`, `PAST_DUE`, `CANCELED`, `EXPIRED`, lapsed period.
  - Wrong tier, wrong creator and wrong app are denied.
  - A `checkAccess` call with no `repo` or no allowlisted `clientId` is denied.
  - A forged service-auth `iss` (not the space authority) is rejected.
  - Blocked, moderated and age-restricted fans are denied.
  - The creator is allowed through authority self-access.
- **Privacy.**
  - Space records, blobs and labels never appear in public Jetstream, public
    `getBlob`, search, Open Graph or logs (confirms the source-level blob finding live).
  - A non-member CID fetch fails.
  - Confirm live that public `sync.getBlob` returns `BlobNotFound` for
    space-only CIDs.
- **Revocation.** Measure the actual time from an entitlement change to denial,
  with and without `notifyCredentialsRevoked`, including after account
  migration (where revocations are lost).
- **Portability.**
  - Export a creator's spaces and import them into the second PDS.
  - A clean foryour.fans instance rebuilds bodies and playable media from
    Spaces plus key recovery, without billing data.
- **Failure.**
  - Kill the PDS mid-sync and check gap recovery (`RepoGapError`, cursors).
  - Handle `SpaceDeleted` and `SpaceNotFound` correctly.
  - Expired notification registration is renewed.
  - Large-video memory behaviour of `getBlob()` is acceptable.
- **Load.** Measure credential minting and `checkAccess` at the projected
  subscriber counts per creator.

## Threat model summary

- **Encrypted content inside spaces.** PDS operators, sync services and anyone
  holding a valid credential can read space data. Application-layer AES-256-GCM
  (existing `packages/media/src/encryption.ts`) stays mandatory for bodies,
  media and derivatives. Previews and labels must not leak plaintext metadata.
- **Server key custody.** foryour.fans can decrypt everything it wraps keys for.
  That is required for moderation and serving, and we say so to creators.
- **Creator recovery.** Not built. Creators must be able to recover or transfer
  keys to another compatible service before any cutover. Without that, owning
  the bytes is not real ownership.
- **Allowed apps.** Once `checkAccess` allows a fan, any app that fan authorizes
  can sync the space. Client attestation is optional, and `managedspace`
  ignores `allowedApps`. Mitigation: the contract passes `clientId`, so our
  `checkAccess` denies reads when `clientId` is absent or not allowlisted.
  Content stays encrypted, so third-party apps without key grants see
  ciphertext only.
- **Irreversible downloads.** Revocation stops future access only. Anything
  already downloaded or decrypted cannot be recalled.
- **Authority takedown.** Credentials already issued stay valid until expiry,
  so the 10-min lifetime bounds exposure after a takedown.

## Step 05 evidence (2026-12-02)

Steps 02–05 were built under the owner's waiver (disabled, production
refused, synthetic data only). This is what they established against the
staging acceptance plan above, and what they did not.

| Area | Evidence | Status |
|---|---|---|
| **Access: subscription states, tiers, blocks, the creator** | API matrix (`apps/api/test/spacesVerification.test.ts`). For the creator, the right/higher/lower tier, PENDING, PAST_DUE, CANCELED, EXPIRED, a lapsed period, a creator block and no subscription: the web read path and the key grant agree on every space post. Anonymous viewers get locked stubs. `checkAccess` covers the same decisions for PDS reads (step 02 tests, live 19/19). | Met in tests; one PDS |
| **Access: wrong app, forged `iss`, missing `repo`/`clientId`** | Step 02 unit tests and the live run (attested vs. unattested client). | Met in tests; one PDS |
| **Privacy: bodies off public surfaces** | Matrix: `/feed`, creator feed and posts, `/search`, `/discover` never contain a body. Open Graph metadata never uses gated text. Postgres holds ciphertext only. Space records stay off public repo endpoints (live, step 03). Metrics carry no identifiers. | Met for the surfaces tested. Logs reviewed in code, not by a log scan |
| **Missing mappings, deleted/suspended actors** | Missing key → `bodyUnavailable` and grant 404. Suspended creator → 404 and grant denied. Deleted space → the sync worker's empty-repo handling soft-deletes rows after the grace period (unit test). | Met in tests. `SpaceDeleted` and policy drift are not handled as lifecycle events |
| **Browser** | The Playwright suite (41) runs with every gated post on the Spaces path. `e2e/subscriber-spaces.spec.ts` checks a visitor sees a locked post and a subscriber the decrypted body, on the post page and the feed. | Met (in-memory space store) |
| **Revocation** | Web reads re-check entitlement on every request (immediate). Other apps lose access at the next credential mint (≤ 10 min). Push revocation (`notifyCredentialsRevoked`) is not built. | **Not met** for the p99 ≤ 60 s budget for other apps |
| **Private sync freshness** | Our own writes are visible to entitled viewers at once (row and cache written at publish). Writes by other apps arrive after the poll interval plus grace (default 5 + 10 min). | **Not met** for other apps' writes (budget p95 ≤ 30 s). Needs `notifySpaceUpdate` |
| **`checkAccess` latency, load** | Not measured under load. A 20-post subscriber feed, in-process on a laptop: private p50/p95/p99 = 8.8/19.9/28.0 ms; space = 12.6/29.2/52.4 ms. | **Not measured** at projected subscriber counts |
| **Private media** | Images ≤ 5 MB encrypted in spaces. Object storage still serves fans. | Video over 5 MB **not supported** |
| **Migration, rollback** | Resumable copy, fenced cutover, lossless rollback; live on one PDS ([rehearsal](./spaces-migration-rehearsal.md)). | Backup restore, rebuild without legacy bodies or S3, and a second PDS **owed** |
| **Product** | Read path (05a), creator status and consent (05b), copy audit (05c). | Met |
| **Observability** | `spaces_post_bodies_total`, `spaces_fence_refusals_total`, `spaces_checkaccess_decisions_total`, sync-worker pass logs; thresholds in the [canary runbook](./spaces-canary-runbook.md). | Met for staging; not wired to an alerting system |

A bug found by this step's verification: since step 03 the key grant had
refused every `at:space/` URI, so no client could get the key for a space
record. Fixed in 05d.

## Decision

- **Prerequisite GO/DEFER for steps 02–05: DEFER.** Re-run step 01 once gaps 1–2
  are closed. Both depend on things outside the codebase: an upstream or
  commissioned security review, and written policy from a host (or a decision
  to self-host the PDS).
- **Production GO/DEFER: DEFER** (re-assessed 2026-12-02, after step 05).
  The project-side product and verification work is done; these gaps remain:
  1. **No independent security review** of the Spaces protocol and our
     integration (gap 1 above).
  2. **No host policy on adult content in spaces** (gap 2), or a decision to
     self-host the PDS.
  3. **One reference PDS only.** The plan needs two, then a third-party beta
     host.
  4. **Revocation for other apps** is bounded by the 10-minute credential,
     not p99 ≤ 60 s. **Upstream-blocked (step 06f finding):** on PDS 0.6.1,
     `com.atproto.space.notifyCredentialsRevoked` needs:
     - service auth from the space *authority*;
     - the revoked credentials' `jti`s, which only the authority's PDS mints.

     The PDS never sends it itself under managedspace, and a managing app
     never learns credential IDs. We have nothing to push until upstream
     gives managedspace a revoke path.
  5. **Sync freshness for other apps' writes** is minutes, not p95 ≤ 30 s:
     `notifySpaceUpdate` is not registered (upstream #5491). In practice,
     today only the creator writes into their spaces, through us, and we
     index those writes as we make them. So polling only matters for the
     creator editing through another app.
  6. **Load:** `checkAccess` measured in step 06e ([load report](./spaces-load.md)):
     about 800 checks/s per API process, p50 3.3 ms single-request, flat
     from 10k to 50k subscribers. Fixed: DID documents are now cached, where
     before every check went to PLC. Open: credential mint latency on a real
     host, key-grant load, and the per-IP limit (6000/min per PDS) as a
     threshold decision.
  7. **Video over 5 MB** can't go into a space. Design (chunked media) in
     [large media](./spaces-large-media.md); not built.
  8. **Rehearsals:** backup restore with keys, and rebuild without legacy
     bodies or S3, are done (step 06d,
     [recovery rehearsal](./spaces-recovery-rehearsal.md)). Finding: keys live
     only in Postgres, so **the recovery point for space content is the last
     database backup**. Still owed: account migration between PDS hosts
     (needs gap 3).
  9. ~~**Production config:** Spaces content requires
     `CREATOR_OWNED_GATED_CONTENT_ENABLED`.~~ Closed in code by step 06a: it
     now needs only `CREATOR_OWNED_PDS_ENABLED` and `CONTENT_KEY_WRAP_SECRET`.
     The production refusal of `ATPROTO_SPACES_ENABLED` stays until step 06
     is authorized with a GO.
  10. **Lifecycle:** retirement built in step 06f (`migrate:spaces --retire`,
      below); handled in code by step 06c: `SpaceDeleted`,
      `SpaceNotFound`, policy drift, orphaned empty spaces. On PDS 0.6.1 a
      deletion reads as `SpaceNotFound`, so it needs an operator to confirm.
      Still open: retirement (deleting retained snapshots and legacy copies),
      and alerting on lifecycle issues.
  11. **Independent product blockers** unrelated to Spaces: no real payment
      or payout processor, age verification and KYC vendors
      (docs/final-architecture.md).

  A reviewable staging canary plan is in
  [the canary runbook](./spaces-canary-runbook.md). Production rollout
  (step 06) needs its own authorization and gaps 1–3 closed at minimum
  (9 is closed in code). Step 06 preparation is in
  [the rollout record](./spaces-rollout.md).

If the project chooses to self-host the PDS, gap 2 becomes a policy decision
for this project rather than a dependency on another host.

### Waiver for step 02 (2026-12-01)

The project owner waived the prerequisite gate for **step 02 only**, with the
integration disabled, refused in production and no content migration.
Gaps 1–2 stay open, and this decision stays DEFER. What was built, and what
step 02 could not verify live, is in [the implementation notes](./spaces-implementation.md).
A live test on one local reference PDS 0.6.1 now covers the `checkAccess`
contract, admit/deny and revocation at mint; see the implementation notes. It
is one instance, not the two the staging plan requires.
Two project-side findings above are now resolved:

- `canAccess` checks period end and tier ownership (PR #37).
- `KeyGrantService` uses the same decision (`evaluateEntitlement`).

On 2026-12-01 and 2026-12-02 the owner extended the waiver to steps 03 and 04
under the same conditions: disabled, refused in production, synthetic data
only, no live account or content migration and no destructive cleanup.
Step 04's progress and rehearsal evidence are in
[the migration rehearsal report](./spaces-migration-rehearsal.md). The
waiver does not change either decision below: both stay DEFER.
