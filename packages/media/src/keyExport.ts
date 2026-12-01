import { createCipheriv, createDecipheriv, createHash, randomBytes, scrypt as scryptCallback } from "node:crypto";

/**
 * Creator content-key export: a portable, versioned file that lets a creator
 * recover the content keys for their gated posts/media without foryour.fans.
 * See docs/creator-key-recovery.md for the format spec, the threat model and
 * the plan for storing exports in the creator's own permissioned space.
 *
 * The structure is age-like and multi-recipient:
 *
 * - A random 32-byte **file key** encrypts the payload (the content keys)
 *   with AES-256-GCM.
 * - Each **recipient stanza** wraps that file key independently. Today the
 *   only stanza type is `scrypt` (a creator-chosen passphrase). Future types
 *   plug in through `KeyExportRecipient` / `KeyExportIdentity` without a
 *   format change: openers skip stanza types they don't understand.
 * - The header fields (format, version, creatorDid, createdAt, keyCount) are
 *   bound to both the payload and every stanza as GCM additional data, so
 *   they cannot be edited without breaking decryption.
 */

export const KEY_EXPORT_FORMAT = "foryour.fans/content-key-export";
export const KEY_EXPORT_VERSION = 1;

const FILE_KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const SALT_BYTES = 16;

/** Default scrypt cost: N = 2^17, r = 8, p = 1 (≈128 MiB, OWASP's scrypt baseline). */
export const DEFAULT_SCRYPT_LOG_N = 17;
const MIN_SCRYPT_LOG_N = 15;
/** Upper bounds an opener accepts, so a crafted file can't demand unbounded memory/CPU. */
const MAX_SCRYPT_LOG_N = 20;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;

/** One exported content key. Field names are part of the v1 format. */
export interface ExportedContentKey {
  /** AT URI of the encrypted record (fans.foryour.post or fans.foryour.media). */
  subjectUri: string;
  subjectType: string;
  /** foryour.fans post id, when the key belongs to a post. App-internal; informational. */
  postId: string | null;
  algorithm: string;
  /** Base64 raw 32-byte content key. */
  key: string;
  audience: string;
  /** The minimum tier, when `audience` is TIER. `atRkey` is the portable identifier. */
  requiredTier: { id: string; atRkey: string | null; name: string } | null;
  accessPolicyUri: string | null;
  createdAt: string;
}

export interface KeyExportStanza {
  type: string;
  [field: string]: unknown;
}

export interface KeyExportFile {
  format: typeof KEY_EXPORT_FORMAT;
  version: typeof KEY_EXPORT_VERSION;
  creatorDid: string;
  createdAt: string;
  keyCount: number;
  recipients: KeyExportStanza[];
  payload: { algorithm: "AES-256-GCM"; iv: string; ciphertext: string };
}

/** Wraps the file key for one recipient. Implement this to add a recipient type. */
export interface KeyExportRecipient {
  readonly type: string;
  wrap(fileKey: Buffer, headerAad: Buffer): Promise<KeyExportStanza>;
}

/** Recovers the file key from a stanza it understands; returns null for stanzas it doesn't. */
export interface KeyExportIdentity {
  unwrap(stanza: KeyExportStanza, headerAad: Buffer): Promise<Buffer | null>;
}

export class KeyExportError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "KeyExportError";
  }
}

export async function createKeyExport(
  params: { creatorDid: string; keys: ExportedContentKey[]; createdAt?: Date },
  recipients: KeyExportRecipient[],
): Promise<KeyExportFile> {
  if (recipients.length === 0) {
    throw new KeyExportError("a key export needs at least one recipient");
  }
  const header = {
    creatorDid: params.creatorDid,
    createdAt: (params.createdAt ?? new Date()).toISOString(),
    keyCount: params.keys.length,
  };
  const aad = headerAad(header);
  const fileKey = randomBytes(FILE_KEY_BYTES);
  try {
    const stanzas: KeyExportStanza[] = [];
    for (const recipient of recipients) {
      stanzas.push(await recipient.wrap(fileKey, aad));
    }
    const sealed = seal(Buffer.from(JSON.stringify({ keys: params.keys }), "utf8"), fileKey, aad);
    return {
      format: KEY_EXPORT_FORMAT,
      version: KEY_EXPORT_VERSION,
      ...header,
      recipients: stanzas,
      payload: { algorithm: "AES-256-GCM", iv: sealed.iv, ciphertext: sealed.ciphertext },
    };
  } finally {
    fileKey.fill(0);
  }
}

export async function openKeyExport(
  file: unknown,
  identities: KeyExportIdentity[],
): Promise<{ creatorDid: string; createdAt: string; keys: ExportedContentKey[] }> {
  const parsed = parseFile(file);
  const aad = headerAad(parsed);
  let fileKey: Buffer | null = null;
  for (const stanza of parsed.recipients) {
    for (const identity of identities) {
      fileKey = await identity.unwrap(stanza, aad);
      if (fileKey) break;
    }
    if (fileKey) break;
  }
  if (!fileKey) {
    throw new KeyExportError("no recipient in this export could be unlocked with the given credentials");
  }
  try {
    const plaintext = open(parsed.payload.iv, parsed.payload.ciphertext, fileKey, aad);
    const body = JSON.parse(plaintext.toString("utf8")) as { keys?: ExportedContentKey[] };
    if (!Array.isArray(body.keys) || body.keys.length !== parsed.keyCount) {
      throw new KeyExportError("export payload does not match its header keyCount");
    }
    return { creatorDid: parsed.creatorDid, createdAt: parsed.createdAt, keys: body.keys };
  } finally {
    fileKey.fill(0);
  }
}

/** Passphrase recipient: the file key is wrapped under an scrypt-derived key. */
export function passphraseRecipient(passphrase: string, options: { logN?: number } = {}): KeyExportRecipient {
  const logN = options.logN ?? DEFAULT_SCRYPT_LOG_N;
  if (!Number.isInteger(logN) || logN < MIN_SCRYPT_LOG_N || logN > MAX_SCRYPT_LOG_N) {
    throw new KeyExportError(`scrypt logN must be an integer between ${MIN_SCRYPT_LOG_N} and ${MAX_SCRYPT_LOG_N}`);
  }
  return {
    type: "scrypt",
    async wrap(fileKey, aad) {
      const salt = randomBytes(SALT_BYTES);
      const params = { logN, r: 8, p: 1 };
      const kek = await deriveScryptKey(passphrase, salt, params);
      try {
        const sealed = seal(fileKey, kek, stanzaAad(aad, "scrypt"));
        return { type: "scrypt", salt: salt.toString("base64"), ...params, iv: sealed.iv, wrappedKey: sealed.ciphertext };
      } finally {
        kek.fill(0);
      }
    },
  };
}

export function passphraseIdentity(passphrase: string): KeyExportIdentity {
  return {
    async unwrap(stanza, aad) {
      if (stanza.type !== "scrypt") return null;
      const { salt, logN, r, p, iv, wrappedKey } = stanza as Record<string, unknown>;
      if (
        typeof salt !== "string" ||
        typeof iv !== "string" ||
        typeof wrappedKey !== "string" ||
        !isIntInRange(logN, MIN_SCRYPT_LOG_N, MAX_SCRYPT_LOG_N) ||
        !isIntInRange(r, 1, MAX_SCRYPT_R) ||
        !isIntInRange(p, 1, MAX_SCRYPT_P)
      ) {
        throw new KeyExportError("malformed or out-of-bounds scrypt stanza");
      }
      const kek = await deriveScryptKey(passphrase, Buffer.from(salt, "base64"), { logN, r, p });
      try {
        const fileKey = open(iv, wrappedKey, kek, stanzaAad(aad, "scrypt"));
        return fileKey.length === FILE_KEY_BYTES ? fileKey : null;
      } catch {
        // Wrong passphrase (GCM auth failure): not this identity's stanza.
        return null;
      } finally {
        kek.fill(0);
      }
    },
  };
}

/** Exported for the format spec/tests: the additional data every GCM operation binds. */
export function headerAad(header: { creatorDid: string; createdAt: string; keyCount: number }): Buffer {
  const canonical = [KEY_EXPORT_FORMAT, String(KEY_EXPORT_VERSION), header.creatorDid, header.createdAt, String(header.keyCount)].join("\n");
  return createHash("sha256").update(canonical, "utf8").digest();
}

function stanzaAad(aad: Buffer, type: string): Buffer {
  return Buffer.concat([aad, Buffer.from(`\nrecipient:${type}`, "utf8")]);
}

function seal(plaintext: Buffer, key: Buffer, aad: Buffer): { iv: string; ciphertext: string } {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(aad);
  const enc = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return { iv: iv.toString("base64"), ciphertext: Buffer.concat([enc, cipher.getAuthTag()]).toString("base64") };
}

function open(ivB64: string, ciphertextB64: string, key: Buffer, aad: Buffer): Buffer {
  const iv = Buffer.from(ivB64, "base64");
  const blob = Buffer.from(ciphertextB64, "base64");
  if (iv.length !== IV_BYTES || blob.length < TAG_BYTES) {
    throw new KeyExportError("malformed ciphertext");
  }
  const decipher = createDecipheriv("aes-256-gcm", key, iv);
  decipher.setAAD(aad);
  decipher.setAuthTag(blob.subarray(blob.length - TAG_BYTES));
  try {
    return Buffer.concat([decipher.update(blob.subarray(0, blob.length - TAG_BYTES)), decipher.final()]);
  } catch {
    throw new KeyExportError("decryption failed — wrong key or the export was modified");
  }
}

function deriveScryptKey(passphrase: string, salt: Buffer, params: { logN: number; r: number; p: number }): Promise<Buffer> {
  const N = 2 ** params.logN;
  // Node's default maxmem (32 MiB) is below N=2^17, r=8 (128 MiB); allow 2x headroom.
  const maxmem = 256 * N * params.r;
  return new Promise((resolve, reject) => {
    scryptCallback(passphrase.normalize("NFC"), salt, 32, { N, r: params.r, p: params.p, maxmem }, (error, key) =>
      error ? reject(error) : resolve(key),
    );
  });
}

function parseFile(file: unknown): KeyExportFile {
  const f = file as Partial<KeyExportFile> | null;
  if (!f || typeof f !== "object" || f.format !== KEY_EXPORT_FORMAT) {
    throw new KeyExportError("not a foryour.fans content-key export");
  }
  if (f.version !== KEY_EXPORT_VERSION) {
    throw new KeyExportError(`unsupported export version ${String(f.version)}`);
  }
  if (
    typeof f.creatorDid !== "string" ||
    typeof f.createdAt !== "string" ||
    !isIntInRange(f.keyCount, 0, Number.MAX_SAFE_INTEGER) ||
    !Array.isArray(f.recipients) ||
    !f.payload ||
    typeof f.payload.iv !== "string" ||
    typeof f.payload.ciphertext !== "string"
  ) {
    throw new KeyExportError("malformed export file");
  }
  return f as KeyExportFile;
}

function isIntInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max;
}

