# Spaces load measurements (step 06e)

Status (2026-12-02): `checkAccess` measured on a laptop, against synthetic
subscribers. This is part of readiness gap 6. Credential minting on a real
host, and the read path at projected subscriber counts, are not measured yet.

## How

`apps/api/test/load/checkAccess.load.ts`, opt-in:

```sh
SPACES_LOAD_SUBSCRIBERS=50000 SPACES_LOAD_REQUESTS=2000 \
  pnpm --filter @foryour-fans/api test:spaces-load
```

Each check goes through the real route over real HTTP:
- ES256K service-auth verification;
- the Redis jti replay guard;
- the Postgres entitlement decision, against N active subscribers of one creator.

JWTs are signed before timing, since signing is the PDS's cost. DID resolution
is stubbed. One API process, local Postgres 16 and Redis 7, all on one laptop.

## Results

| Subscribers | Case | Concurrency | Checks/s | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|---|---|
| 10,000 | subscriber (allow) | 1 | 280 | 3.3 | 5.1 | 7.9 |
| 10,000 | subscriber (allow) | 16 | 689 | 23.4 | 29.9 | 33.4 |
| 10,000 | subscriber (allow) | 64 | 768 | 83.1 | 106.4 | 114.3 |
| 10,000 | non-subscriber (deny) | 64 | 844 | 76.9 | 84.3 | 146.1 |
| 50,000 | subscriber (allow) | 1 | 286 | 3.3 | 4.2 | 6.9 |
| 50,000 | subscriber (allow) | 16 | 689 | 23.3 | 29.0 | 33.6 |
| 50,000 | subscriber (allow) | 64 | 798 | 80.3 | 99.5 | 125.3 |
| 50,000 | non-subscriber (deny) | 64 | 883 | 72.2 | 86.8 | 113.1 |

- **Throughput is about 700–900 checks per second per API process.** It is
  CPU-bound: latency grows with concurrency while throughput stays flat. Scale
  out with API replicas; the PDS gives up on a check after 10 s.
- **The subscriber count doesn't matter** once Postgres has current statistics.
  Lookups go through `subscriptions (subscriberUserId, creatorId)`.

## Findings

1. **DID documents weren't cached (fixed in 06e).** `createSigningKeyResolver`
   built an `IdResolver` without a DID cache, so **every** `checkAccess` call,
   one per credential mint, fetched the authority's DID document from PLC.
   That cost a network round trip each time, and PLC rate limits would have
   become our availability limit.
   - It now uses `MemoryCache`: stale after 5 min, dropped after 30 min.
   - A signature that fails against a cached key is retried by `verifyJwt`
     with a forced refresh, so a rotated key is picked up at once.
   - Tested against a fake PLC: 51 lookups without the cache, 1 with it.
2. **The per-IP rate limit caps one PDS at 6000 checks a minute** (about
   100/s), measured: exactly 6000 allowed, then 429. The space host that calls
   us is the *creator's* PDS, so a large shared host would share one budget
   across all its creators' fans. That is well under one process's capacity.
   Credentials last up to 10 minutes, so 100/s is roughly 60,000 credential
   mints per 10 minutes per host IP. The limit is an owner threshold (see
   `docs/spaces-rollout.md`). An option is to key the limit by the verified
   service-auth issuer after verification, keeping a looser per-IP limit in
   front. Unchanged here.
3. **Run `ANALYZE` after a bulk import.** Straight after a 50,000-row insert,
   the planner used the creator-only index: p50 was 6.4 ms and growing with
   size. It fell back to 3.3 ms flat after `ANALYZE`. Autovacuum normally
   handles this. After a large migration, run `ANALYZE subscriptions;`
   by hand.

## Key grants (step 06f)

`KeyGrantService.requestContentKeyGrant` measured in-process, without HTTP
or session lookup. Each call covers the entitlement decision, the key
unwrap and the grant row insert, at 10,000 subscribers:

| Concurrency | Grants/s | p50 ms | p95 ms | p99 ms |
|---|---|---|---|---|
| 1 | 436 | 1.8 | 2.8 | 5.7 |
| 16 | 1671 | 9.1 | 12.0 | 16.4 |
| 64 | 1822 | 34.9 | 40.0 | 42.7 |

Same harness, `-t "key grant"`. Grants are cheaper than `checkAccess`
because there is no ES256K verification. They are bounded by Postgres
writes (one grant row each).

## Not measured yet

- Credential mint latency on a real host. The PDS calls us during a mint, so
  mint time = PDS work + network + the numbers above.
- The read path at projected subscriber counts. Step 05d measured a 20-post
  feed: space posts at p50 12.6 ms and p95 29.2 ms.
