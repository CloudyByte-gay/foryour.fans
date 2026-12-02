import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

export const LIVE_HOST = "fyf.localtest.me";

/**
 * A throwaway self-signed cert for the live test's HTTPS front. Node reads
 * NODE_EXTRA_CA_CERTS only at process start, so it is set here, before the
 * forked test workers (which host the in-process PDS) are spawned.
 */
export default function setup(): () => void {
  const dir = mkdtempSync(join(tmpdir(), "fyf-spaces-live-"));
  execFileSync(
    "openssl",
    [
      "req", "-x509", "-newkey", "ec", "-pkeyopt", "ec_paramgen_curve:prime256v1", "-nodes",
      "-keyout", join(dir, "key.pem"), "-out", join(dir, "cert.pem"), "-days", "1",
      "-subj", `/CN=${LIVE_HOST}`, "-addext", `subjectAltName=DNS:${LIVE_HOST}`,
    ],
    { stdio: "ignore" },
  );
  process.env.FYF_LIVE_CERT_DIR = dir;
  process.env.NODE_EXTRA_CA_CERTS = join(dir, "cert.pem");
  return () => rmSync(dir, { recursive: true, force: true });
}
