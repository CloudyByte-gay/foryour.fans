import { readFile } from "node:fs/promises";
import { stdin, stdout, stderr, argv, env, exit } from "node:process";
import { createInterface } from "node:readline";
import { openKeyExport, openKeyVaultDump, passphraseIdentity } from "../keyExport.js";

/**
 * Opens a foryour.fans content-key export offline and prints the decrypted
 * keys as JSON (docs/creator-key-recovery.md).
 *
 *   node packages/media/dist/scripts/openKeyExport.js <export.json> > keys.json
 *
 * Also opens a key vault dump (the creator's fans.foryour.keyVault records,
 * read from their own account: `{ recoveryKey, contentKeys: [...] }`) with
 * the vault passphrase.
 *
 * The passphrase is read from FORYOUR_FANS_EXPORT_PASSPHRASE if set,
 * otherwise from stdin (prompted, without echo, on a terminal). The output
 * contains raw content keys: store it as carefully as the passphrase.
 */
async function main(): Promise<void> {
  const path = argv[2];
  if (!path) {
    stderr.write("usage: openKeyExport <export.json>\n");
    exit(2);
  }
  const file: unknown = JSON.parse(await readFile(path, "utf8"));
  const passphrase = env.FORYOUR_FANS_EXPORT_PASSPHRASE ?? (await readPassphrase());
  const isVault = typeof file === "object" && file !== null && "recoveryKey" in file && "contentKeys" in file;
  const opened = isVault ? await openKeyVaultDump(file, passphrase) : await openKeyExport(file, [passphraseIdentity(passphrase)]);
  stdout.write(`${JSON.stringify(opened, null, 2)}\n`);
}

function readPassphrase(): Promise<string> {
  return new Promise((resolve) => {
    const rl = createInterface({ input: stdin, output: stdin.isTTY ? stderr : undefined, terminal: stdin.isTTY });
    if (stdin.isTTY) {
      stderr.write("Passphrase: ");
      // Suppress echo of typed characters.
      (rl as unknown as { _writeToOutput: (s: string) => void })._writeToOutput = () => {};
    }
    rl.once("line", (line) => {
      rl.close();
      if (stdin.isTTY) stderr.write("\n");
      resolve(line);
    });
  });
}

main().catch((error: unknown) => {
  stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
  exit(1);
});
