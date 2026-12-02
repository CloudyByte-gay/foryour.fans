import { describe, expect, it } from "vitest";
import {
  createKeyExport,
  generateRecoveryKeyPair,
  KeyExportError,
  openKeyExport,
  openKeyVaultDump,
  openRecoveryKey,
  passphraseIdentity,
  passphraseRecipient,
  recoveryKeyIdentity,
  recoveryKeyRecipient,
  sealRecoveryKey,
  type ExportedContentKey,
} from "./keyExport.js";

/** Minimum logN keeps these tests fast; production uses the default 17. */
const FAST = { logN: 15 };
const DID = "did:plc:recoverykeytest";

function key(n: number): ExportedContentKey {
  return {
    subjectUri: `at:space/${DID}/fans.foryour.audience/3abc/${DID}/fans.foryour.post/3p${n}`,
    subjectType: "post",
    postId: null,
    algorithm: "AES-256-GCM",
    key: Buffer.alloc(32, n).toString("base64"),
    audience: "SUBSCRIBERS",
    requiredTier: null,
    accessPolicyUri: null,
    createdAt: "2026-12-02T00:00:00.000Z",
  };
}

describe("x25519 recovery key recipient", () => {
  it("seals to the public key alone; only the private key opens it", async () => {
    const creator = generateRecoveryKeyPair();
    const file = await createKeyExport({ creatorDid: DID, keys: [key(1)] }, [recoveryKeyRecipient(creator.publicKey)]);
    expect(file.recipients).toEqual([expect.objectContaining({ type: "x25519", recipient: creator.publicKey.toString("base64") })]);
    expect(JSON.stringify(file)).not.toContain(key(1).key);

    expect((await openKeyExport(file, [recoveryKeyIdentity(creator)])).keys).toEqual([key(1)]);
    const other = generateRecoveryKeyPair();
    await expect(openKeyExport(file, [recoveryKeyIdentity(other)])).rejects.toBeInstanceOf(KeyExportError);
  });

  it("uses a fresh ephemeral key per seal", async () => {
    const creator = generateRecoveryKeyPair();
    const a = await createKeyExport({ creatorDid: DID, keys: [key(1)] }, [recoveryKeyRecipient(creator.publicKey)]);
    const b = await createKeyExport({ creatorDid: DID, keys: [key(1)] }, [recoveryKeyRecipient(creator.publicKey)]);
    expect(a.recipients[0]!.epk).not.toBe(b.recipients[0]!.epk);
  });

  it("refuses a tampered header or stanza", async () => {
    const creator = generateRecoveryKeyPair();
    const file = await createKeyExport({ creatorDid: DID, keys: [key(1)] }, [recoveryKeyRecipient(creator.publicKey)]);
    await expect(openKeyExport({ ...file, creatorDid: "did:plc:someoneelse" }, [recoveryKeyIdentity(creator)])).rejects.toThrow();
    const stanza = { ...file.recipients[0]!, epk: generateRecoveryKeyPair().publicKey.toString("base64") };
    await expect(openKeyExport({ ...file, recipients: [stanza] }, [recoveryKeyIdentity(creator)])).rejects.toThrow();
  });

  it("mixes with a passphrase stanza: either opens the file", async () => {
    const creator = generateRecoveryKeyPair();
    const file = await createKeyExport({ creatorDid: DID, keys: [key(1), key(2)] }, [
      recoveryKeyRecipient(creator.publicKey),
      passphraseRecipient("correct horse battery", FAST),
    ]);
    expect((await openKeyExport(file, [recoveryKeyIdentity(creator)])).keys).toHaveLength(2);
    expect((await openKeyExport(file, [passphraseIdentity("correct horse battery")])).keys).toHaveLength(2);
  });

  it("rejects a public key of the wrong size", () => {
    expect(() => recoveryKeyRecipient(Buffer.alloc(31))).toThrow(KeyExportError);
  });
});

describe("sealed recovery key", () => {
  it("round-trips with the passphrase and opens what was sealed to it", async () => {
    const creator = generateRecoveryKeyPair();
    const sealed = await sealRecoveryKey(creator, "a long recovery passphrase", FAST);
    expect(sealed).toMatchObject({ format: "foryour.fans/recovery-key", version: 1, algorithm: "X25519" });
    expect(JSON.stringify(sealed)).not.toContain(creator.privateKey.toString("base64"));

    const opened = await openRecoveryKey(JSON.parse(JSON.stringify(sealed)), "a long recovery passphrase");
    expect(opened.publicKey.equals(creator.publicKey)).toBe(true);
    expect(opened.privateKey.equals(creator.privateKey)).toBe(true);

    const file = await createKeyExport({ creatorDid: DID, keys: [key(3)] }, [recoveryKeyRecipient(creator.publicKey)]);
    expect((await openKeyExport(file, [recoveryKeyIdentity(opened)])).keys).toEqual([key(3)]);
  });

  it("refuses a wrong passphrase", async () => {
    const sealed = await sealRecoveryKey(generateRecoveryKeyPair(), "a long recovery passphrase", FAST);
    await expect(openRecoveryKey(sealed, "not the passphrase")).rejects.toThrow(/wrong passphrase/);
  });

  it("refuses a swapped public key (header binding)", async () => {
    const sealed = await sealRecoveryKey(generateRecoveryKeyPair(), "a long recovery passphrase", FAST);
    const swapped = { ...sealed, publicKey: generateRecoveryKeyPair().publicKey.toString("base64") };
    await expect(openRecoveryKey(swapped, "a long recovery passphrase")).rejects.toThrow(KeyExportError);
  });

  it("refuses unbounded scrypt parameters", async () => {
    const sealed = await sealRecoveryKey(generateRecoveryKeyPair(), "a long recovery passphrase", FAST);
    await expect(openRecoveryKey({ ...sealed, kdf: { ...sealed.kdf, logN: 30 } }, "a long recovery passphrase")).rejects.toThrow(
      /malformed/,
    );
  });
});

describe("openKeyVaultDump (offline vault recovery)", () => {
  it("opens every entry with just the passphrase, counting ones it can't", async () => {
    const creator = generateRecoveryKeyPair();
    const sealedKey = await sealRecoveryKey(creator, "a long recovery passphrase", FAST);
    const entries = [];
    for (const n of [1, 2]) {
      entries.push({ sealed: await createKeyExport({ creatorDid: DID, keys: [key(n)] }, [recoveryKeyRecipient(creator.publicKey)]) });
    }
    const stranger = await createKeyExport({ creatorDid: DID, keys: [key(9)] }, [recoveryKeyRecipient(generateRecoveryKeyPair().publicKey)]);
    const dump = JSON.parse(JSON.stringify({ recoveryKey: { sealedKey }, contentKeys: [...entries, { sealed: stranger }] }));

    const opened = await openKeyVaultDump(dump, "a long recovery passphrase");
    expect(opened.keys).toEqual([key(1), key(2)]);
    expect(opened.unreadable).toBe(1);
    await expect(openKeyVaultDump(dump, "wrong wrong wrong")).rejects.toThrow(/wrong passphrase/);
    await expect(openKeyVaultDump({}, "a long recovery passphrase")).rejects.toThrow(/not a key vault dump/);
  });
});
