import { describe, expect, it } from "vitest";
import {
  createKeyExport,
  type ExportedContentKey,
  type KeyExportFile,
  type KeyExportIdentity,
  type KeyExportRecipient,
  KeyExportError,
  openKeyExport,
  passphraseIdentity,
  passphraseRecipient,
} from "./keyExport.js";

// The minimum cost the format accepts, to keep the suite fast. Production uses DEFAULT_SCRYPT_LOG_N.
const FAST = { logN: 15 };
const PASSPHRASE = "correct horse battery staple";

function sampleKey(n: number): ExportedContentKey {
  return {
    subjectUri: `at://did:plc:creator/fans.foryour.post/${n}`,
    subjectType: "post",
    postId: `post-${n}`,
    algorithm: "AES-256-GCM",
    key: Buffer.alloc(32, n).toString("base64"),
    audience: n % 2 ? "TIER" : "SUBSCRIBERS",
    requiredTier: n % 2 ? { id: "tier-1", atRkey: "3kabc", name: "Gold" } : null,
    accessPolicyUri: null,
    createdAt: new Date(0).toISOString(),
  };
}

async function sampleExport(keys = [sampleKey(1), sampleKey(2)]): Promise<KeyExportFile> {
  return createKeyExport({ creatorDid: "did:plc:creator", keys }, [passphraseRecipient(PASSPHRASE, FAST)]);
}

describe("content-key export", () => {
  it("round-trips keys with the right passphrase", async () => {
    const keys = [sampleKey(1), sampleKey(2)];
    const file = await sampleExport(keys);

    expect(file.format).toBe("foryour.fans/content-key-export");
    expect(file.keyCount).toBe(2);
    expect(JSON.stringify(file)).not.toContain(keys[0]!.key);

    const opened = await openKeyExport(JSON.parse(JSON.stringify(file)), [passphraseIdentity(PASSPHRASE)]);
    expect(opened.creatorDid).toBe("did:plc:creator");
    expect(opened.keys).toEqual(keys);
  });

  it("round-trips an empty export", async () => {
    const file = await sampleExport([]);
    expect((await openKeyExport(file, [passphraseIdentity(PASSPHRASE)])).keys).toEqual([]);
  });

  it("rejects the wrong passphrase", async () => {
    const file = await sampleExport();
    await expect(openKeyExport(file, [passphraseIdentity("wrong passphrase!!")])).rejects.toBeInstanceOf(KeyExportError);
  });

  it("rejects a tampered header (creatorDid is bound as additional data)", async () => {
    const file = await sampleExport();
    await expect(
      openKeyExport({ ...file, creatorDid: "did:plc:attacker" }, [passphraseIdentity(PASSPHRASE)]),
    ).rejects.toBeInstanceOf(KeyExportError);
  });

  it("rejects a tampered payload", async () => {
    const file = await sampleExport();
    const bytes = Buffer.from(file.payload.ciphertext, "base64");
    bytes[0] = bytes[0]! ^ 1;
    await expect(
      openKeyExport({ ...file, payload: { ...file.payload, ciphertext: bytes.toString("base64") } }, [
        passphraseIdentity(PASSPHRASE),
      ]),
    ).rejects.toBeInstanceOf(KeyExportError);
  });

  it("refuses scrypt parameters beyond the opener's bounds (crafted-file DoS)", async () => {
    const file = await sampleExport();
    const stanza = { ...file.recipients[0]!, logN: 30 };
    await expect(openKeyExport({ ...file, recipients: [stanza] }, [passphraseIdentity(PASSPHRASE)])).rejects.toThrow(
      /out-of-bounds/,
    );
  });

  it("refuses to create a passphrase recipient below the minimum cost", () => {
    expect(() => passphraseRecipient(PASSPHRASE, { logN: 10 })).toThrow(KeyExportError);
  });

  it("rejects files that aren't exports, or a future version", async () => {
    const file = await sampleExport();
    await expect(openKeyExport({ hello: "world" }, [])).rejects.toThrow(/not a foryour.fans/);
    await expect(openKeyExport({ ...file, version: 2 }, [])).rejects.toThrow(/unsupported export version/);
  });

  it("supports additional recipient types alongside the passphrase, and skips unknown stanzas", async () => {
    // Stand-in for a future recipient type (e.g. the space-vault design in
    // docs/creator-key-recovery.md): it holds the file key under a fixed id.
    const vault = new Map<string, Buffer>();
    const testRecipient: KeyExportRecipient = {
      type: "test-vault",
      async wrap(fileKey) {
        vault.set("slot", Buffer.from(fileKey));
        return { type: "test-vault", slot: "slot" };
      },
    };
    const testIdentity: KeyExportIdentity = {
      async unwrap(stanza) {
        return stanza.type === "test-vault" ? (vault.get(String(stanza.slot)) ?? null) : null;
      },
    };

    const keys = [sampleKey(3)];
    const file = await createKeyExport({ creatorDid: "did:plc:creator", keys }, [
      testRecipient,
      passphraseRecipient(PASSPHRASE, FAST),
    ]);
    expect(file.recipients.map((r) => r.type)).toEqual(["test-vault", "scrypt"]);

    // Either recipient alone opens it; an opener that only knows passphrases skips the unknown stanza.
    expect((await openKeyExport(file, [testIdentity])).keys).toEqual(keys);
    expect((await openKeyExport(file, [passphraseIdentity(PASSPHRASE)])).keys).toEqual(keys);
  });
});
