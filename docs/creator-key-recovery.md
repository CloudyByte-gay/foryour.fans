# Creator content-key recovery

Status (2026-12-01):

- **(a) Passphrase export: implemented.**
- **(b) Copy kept in the creator's own account: implemented (2026-12-02),
  disabled like the rest of Spaces.** See [Key vault as built](#key-vault-as-built).
  It stays behind the Spaces gates in
  [`spaces-production-readiness.md`](./spaces-production-readiness.md).

Gated posts on the creator-owned path are encrypted with per-post AES-256-GCM
content keys. foryour.fans generates those keys and stores them wrapped under
`CONTENT_KEY_WRAP_SECRET` (see `packages/media/src/encryption.ts`). If only
foryour.fans can unwrap them, a creator who leaves, or outlives us, owns
ciphertext they can't read. Recovery closes that gap. It is a prerequisite
for any Spaces cutover ([design](./atproto-spaces.md)).

Scope today: content keys exist only when `CREATOR_OWNED_GATED_CONTENT_ENABLED`
is on (dev only). With it off, gated posts stay in Postgres, unencrypted at
the app layer, and the export route returns 501, like `POST /content-keys/grant`.

## (a) Passphrase export

`POST /creators/me/content-keys/export` takes `{ "passphrase": "…" }` (at
least 12 characters) and returns an export file as a JSON download.

- It needs a session and a CSRF token.
- It only exports the session's own DID.
- It returns 404 for a non-creator.
- It is limited to 5 requests per minute per IP, because each export runs
  a ~128 MiB scrypt.
- The passphrase is used once and never stored. Request bodies are not
  logged.

To open an export offline, without foryour.fans:

```sh
node packages/media/dist/scripts/openKeyExport.js export.json > keys.json
# passphrase from FORYOUR_FANS_EXPORT_PASSPHRASE, or prompted on the terminal
```

The library calls are `openKeyExport(file, [passphraseIdentity(passphrase)])`
and `createKeyExport(...)`, both from `@foryour-fans/media`.

### Format v1 (`foryour.fans/content-key-export`)

The design is like [age](https://age-encryption.org): a random 32-byte
**file key** encrypts the payload, and each **recipient stanza**
independently wraps that file key.

```jsonc
{
  "format": "foryour.fans/content-key-export",
  "version": 1,
  "creatorDid": "did:plc:…",
  "createdAt": "2026-12-01T19:22:27.956Z",
  "keyCount": 2,
  "recipients": [
    { "type": "scrypt", "salt": "<b64 16B>", "logN": 17, "r": 8, "p": 1,
      "iv": "<b64 12B>", "wrappedKey": "<b64 ciphertext‖tag>" }
  ],
  "payload": { "algorithm": "AES-256-GCM", "iv": "<b64 12B>", "ciphertext": "<b64 ciphertext‖tag>" }
}
```

**Header binding.** Let `H` be:

```
H = SHA-256( format ‖ "\n" ‖ version ‖ "\n" ‖ creatorDid ‖ "\n" ‖ createdAt ‖ "\n" ‖ keyCount )
```

where each field is written as its UTF-8 string form. Every GCM operation
uses `H` as additional data, so editing the header breaks decryption.

**Payload.**

- Encryption: AES-256-GCM under the file key, with additional data `H`.
- Plaintext: `{"keys": [ExportedContentKey…]}`, with exactly `keyCount`
  entries.
- Each `ExportedContentKey` has these fields: `subjectUri`, `subjectType`,
  `postId`, `algorithm`, `key` (base64, 32 bytes), `audience`,
  `requiredTier {id, atRkey, name} | null`, `accessPolicyUri`, `createdAt`.
- Use the `atRkey` of `requiredTier` as the portable tier identifier.
  `postId` and the tier `id` are internal to foryour.fans.

**`scrypt` stanza.**

- Key derivation: `KEK = scrypt(NFC(passphrase), salt, N = 2^logN, r, p, dkLen = 32)`.
- Wrapping: the file key is wrapped with AES-256-GCM under `KEK`, with
  additional data `H ‖ "\nrecipient:scrypt"`.
- Writer parameters: `logN = 17`, `r = 8`, `p = 1`.
- Opener limits: reject `logN` outside 15–20, `r > 16` or `p > 4`, so a
  crafted file can't demand unbounded memory.

**Rules for openers:**

- Reject any other `format` or `version`.
- Skip stanzas whose `type` you don't understand.
- Any one stanza that unwraps opens the file.

That last rule is how (b) and later recipient types can be added without
a format change: `KeyExportRecipient` / `KeyExportIdentity` in
`packages/media/src/keyExport.ts`.

**`x25519` stanza (creator recovery key).**

- Fields: `recipient` (base64 32-byte X25519 public key), `epk` (base64
  ephemeral public key), `iv`, `wrappedKey`.
- `shared = X25519(ephemeral private, recipient public)`.
- `KEK = HKDF-SHA256(ikm = shared, salt = epk ‖ recipient, info = "foryour.fans/content-key-export/x25519", 32)`.
- Wrapping: the file key under `KEK` with AES-256-GCM and additional data
  `H ‖ "\nrecipient:x25519"`. There is a fresh ephemeral key per stanza.
- Openers skip stanzas whose `recipient` isn't their public key.
- Sealing needs only the public key. That is how the server writes keys to
  the creator's vault without being able to open them later.

**Sealed recovery key (`foryour.fans/recovery-key` v1).** This is the
creator's X25519 private key, protected by their passphrase:

```jsonc
{ "format": "foryour.fans/recovery-key", "version": 1, "algorithm": "X25519",
  "publicKey": "<b64 32B>", "createdAt": "…",
  "kdf": { "type": "scrypt", "salt": "<b64 16B>", "logN": 17, "r": 8, "p": 1 },
  "iv": "<b64 12B>", "ciphertext": "<b64 private key‖tag>" }
```

- Encryption: AES-256-GCM under the scrypt key, with additional data
  `SHA-256(format ‖ "\n" ‖ version ‖ "\n" ‖ "X25519" ‖ "\n" ‖ publicKey ‖ "\n" ‖ createdAt)`.
- Openers apply the same scrypt bounds as above, and check that the
  private key derives the stated public key.

### Threat model

- **The export is only as strong as the passphrase.** scrypt at 2^17 slows
  guessing but cannot save a weak passphrase. The minimum is 12 characters.
  The UI should push for a generated passphrase.
- **The passphrase reaches our server.** Key derivation runs server-side.
  This adds no new trust, because the server can already unwrap every
  content key. The passphrase only exists in memory for the length of the
  request.
- **Recovery does not remove our access.** foryour.fans can still decrypt.
  Recovery gives the creator *independence* from us, not *confidentiality*
  from us.
- **An export is a snapshot.** Posts created after it are not included, so
  creators must re-export. (b) removes this limitation.
- **A file plus its passphrase unlocks everything.** The holder can decrypt
  every gated post and media item in the export, across all tiers, wherever
  they can obtain the ciphertext. Treat the file like a password vault.

## (b) Keeping the export in the creator's own space

**Why not wrap to the creator's PDS key?** The Spaces beta gives every
account a `#atproto_kem` key. In `@atproto/pds 0.6.1` it is a secp256k1 key
that the PDS generates and holds itself, and it is used only for space-sync
HMACs (`actor-store.js`; `com.atproto.server.reserveKemKey`). No endpoint
lets an app or the account decrypt with it. Anything wrapped to it would be
unrecoverable. If atproto later exposes app-usable decryption for that key,
it becomes one more recipient type (`atproto-kem`).

**Design.** The workable "tie it to the creator's identity" option is to
store the export in a **personal space** that the creator's DID controls:

| Piece | Proposal |
|---|---|
| Space type | `fans.foryour.keyVault`, `key: literal:self`, policy `com.atproto.personalspace.policy`. Only the authority (the creator) and apps they authorize can read it |
| Record | `fans.foryour.keyVault.export`: `{ export: <format v1 file>, keyCount, createdAt }` |
| Size | Space records are limited to 1 MiB, which fits about 2,000 keys. Larger exports go in a blob (`com.atproto.repo.uploadBlob`, referenced from the record) |
| OAuth | `space:fans.foryour.keyVault?manage=create&action=create,update` for the creator. This joins the `space:` scope work in Spaces step 02 |

**What this adds:**

- The export lives in the creator's own repo.
- It moves with their account (`getRepo` / `importRepo`).
- It survives foryour.fans going away.
- Any app the creator authorizes can find it.

**Keep the passphrase layer inside the space.** Spaces are access control,
not end-to-end encryption, so the PDS operator could otherwise read the keys.

**Making it update automatically.** A vault copy that updates on its own
can't require the passphrase on every write, and we never keep the
passphrase. The intended fix is a **creator recovery key** recipient
(`x25519`):

1. The creator's browser generates an X25519 key pair.
2. The private half is stored as its own passphrase-protected record in the
   vault.
3. The server encrypts each new export to the public half (ECDH plus HKDF
   to wrap the file key), and writes it to the vault without needing the
   passphrase.

The format's recipient list already allows for this. Building it requires
a key-generation step in the creator UI.

**Gates.** (b) is Spaces work, so it follows the readiness DEFER. Only the
security-review gap applies here. The host adult-content gap doesn't,
because a vault holds keys, not content.

It is the smallest possible first Spaces use: a personal space with no
subscribers and no `managedspace`. That makes it a good first staging
experiment once step 02 opens.

## Key vault as built

This differs from the design above in one way: the vault holds **one sealed
record per content key**, not a whole export rewritten on every change.
Per-key records give four things:
- constant work per post;
- no 1 MiB record limit;
- a key reaches the vault as its post is published;
- deleting a key deletes one record.

| Piece | As built |
|---|---|
| Space | `fans.foryour.keyVault`, skey `self`, `com.atproto.personalspace.policy` |
| `fans.foryour.vaultRecoveryKey` (rkey `self`) | `{ sealedKey: <foryour.fans/recovery-key v1>, createdAt }` |
| `fans.foryour.vaultContentKey` (rkey `k` + 40 hex chars of SHA-256(subjectUri)) | `{ subjectUri, subjectType, sealed: <content-key export v1, keyCount 1, x25519 recipient>, createdAt }` |
| OAuth | A second token in `creatorSpacesScope()`: `space:fans.foryour.keyVault`, authority `self`, read/create/update/delete, manage `create` (it can't delete or re-policy the vault) |
| Code | `CreatorKeyVault` (packages/content `keyVault.ts`), `createLexKeyVaultStore` (packages/atproto), routes in `apps/api/src/routes/spacesCreator.ts` |

**Flow:**

1. **Set up.** `POST /creators/me/key-vault { passphrase }`.
   1. The server generates an X25519 recovery key and seals its private half
      under the passphrase.
   2. It creates the vault and writes the sealed recovery key to it.
   3. It keeps only the public half (`Creator.keyVaultPublicKey`).
   4. It seals every existing content key into the vault.

   Calling it again replaces the recovery key and re-seals everything.
2. **Keep it current.**
   - Publishing or editing a gated post seals its new keys straight away
     (`onContentKeysChanged`).
   - Each sync worker pass catches up anything that failed, and removes
     copies of keys we no longer hold.
   - `ContentKey.vaultRecipient` records which recovery key each copy is
     sealed to.
   - A failed vault write never fails a publish.
3. **Restore into foryour.fans.** `POST /creators/me/key-vault/restore { passphrase }`.
   1. It opens the vault and recreates every key our database lacks.
   2. It never overwrites a key we hold.
   3. It skips a TIER key whose tier no longer exists, because restoring it
      tier-less would make it subscribers-wide.
   4. A full space sync then rebuilds the posts.
4. **Recover without foryour.fans.** Read the two record types from your
   account with any atproto client, then:

   ```sh
   node packages/media/dist/scripts/openKeyExport.js vault.json > keys.json
   # vault.json = { "recoveryKey": <vaultRecoveryKey value>, "contentKeys": [<vaultContentKey value>, …] }
   ```

**Trust:**
- **The passphrase and the private half reach our server once, in memory,
  at set-up and restore.** This is the same trust as the passphrase export:
  we already hold every content key. The vault gives creators independence
  from us, not confidentiality from us.
- **The host stores only sealed material.** Sealing new keys needs only the
  public half, so we can't open the vault later without the passphrase.
- **A lost passphrase can't be recovered.** Setting up again with a new
  passphrase re-seals every key we still hold.

**What it fixes.** The step 06d rehearsal found that a post written after
the last database backup was unrecoverable, because its key only lived in
Postgres. With a vault, the same rehearsal recovers that post: restore,
then a full sync (`backupRestore.rehearsal.test.ts`). It is live-tested on
PDS 0.6.1: personal-space creation, sealed records, and restore after key
loss.

## Not done yet

- **Web UI.** There is no creator-settings screen for exporting yet. The
  creator-owned path itself is dev-only.
- ~~**Import.**~~ Done for vault copies: `POST /creators/me/key-vault/restore`.
  A passphrase *export* file still has no import endpoint.
- **Key rotation and `CONTENT_KEY_WRAP_SECRET` rotation.** Both are out of
  scope here.
