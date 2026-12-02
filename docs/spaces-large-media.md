# Media over 5 MB in spaces (readiness gap 7): design

Status (2026-12-02): **design only. Not built.**

## Today

`fans.foryour.media.blob` has `maxSize: 5000000`, and AES-256-GCM adds 16
bytes. So the Spaces repository and the migration job refuse any asset over
4,999,984 bytes:
- the repository returns `PostMediaError`;
- the migration job marks it `BLOCKED` with `media-too-large`.

Such media stays in app object storage, private with foryour.fans, and the
creator's status page says so ("needs attention"). That is safe, but it means
most videos aren't portable, and a full migration can't be called complete.

A second limit: `@atproto/lex-space` `getBlob()` buffers the whole response in
memory. Even with a higher limit, large blobs are costly to read back and
verify.

## Options

| Option | How | For | Against |
|---|---|---|---|
| **A. Chunked media (recommended)** | Split the plaintext into ≤ 4 MiB chunks. Encrypt each with the asset's key, using AES-256-GCM with a per-chunk IV and AAD = `subjectUri ‖ chunk index ‖ chunk count`. Upload each as a blob. An additive Lexicon field `chunks: [{ blob, size }]` sits beside `blob`, and `blob` holds chunk 0 | Works on every PDS today. Bounded memory on read, verify and restore. Range-friendly playback (fetch chunk *n*). Index-and-count AAD makes reordering and truncation detectable | Lexicon change (additive). The player needs a client that fetches and decrypts chunks, or the server must reassemble. More blobs count against host quotas |
| B. Wait for upstream | Larger space blob limits, or streaming `getBlob` | No format work | No date. The memory problem stays |
| C. Keep it private | Leave >5 MB media in app storage (today's behavior) | Nothing to build | Not portable. Migration never completes for video creators |

## Recommended: A, when video portability matters

1. **Lexicon (additive).** Add `chunks` to `fans.foryour.media`. Old readers
   still see `blob` (chunk 0) and fail closed, because decrypting one chunk
   alone doesn't verify as the whole asset.
2. **Write path.** `AtprotoSpacesContentRepository` media upload and
   `SpacesMigrator` copy:
   - encrypt and upload chunk by chunk;
   - write the record last;
   - on failure, existing rollback deletes the record, and orphaned chunk
     blobs are left for host GC, as unreferenced blobs are today.
3. **Read and verify.** `SpaceBlobReader` per chunk. Verification and
   `SpaceMediaRestorer` stream chunk by chunk and compare the total size and
   a hash of the plaintext.
4. **Serving.**
   - App storage keeps serving fans, so nothing changes in step 1.
   - A client that reads from the space with a key grant decrypts chunk by
     chunk.
5. **Quotas.** Measure per-host blob quotas before enabling (readiness
   operations gate).

Estimated size: one PR for Lexicon and write path, one for read, verify and
restore, and a live test on the reference PDS with a >5 MB asset.
