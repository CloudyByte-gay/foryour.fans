import { defineConfig } from "vitest/config";

// Opt-in Spaces live checks against a real local PDS (test/live). Not part of
// `pnpm test`: needs openssl, DNS for *.localtest.me, and ~30 s.
export default defineConfig({
  test: {
    include: ["test/live/**/*.live.ts"],
    globalSetup: ["test/live/globalSetup.ts"],
    // Forked workers inherit NODE_EXTRA_CA_CERTS set by globalSetup.
    pool: "forks",
    testTimeout: 60_000,
    hookTimeout: 180_000,
  },
});
