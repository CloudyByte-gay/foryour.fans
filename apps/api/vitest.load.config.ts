import { defineConfig } from "vitest/config";

// Opt-in Spaces load measurements (test/load). Not part of `pnpm test`:
// they seed thousands of synthetic rows and take a minute or two.
export default defineConfig({
  test: {
    include: ["test/load/**/*.load.ts"],
    pool: "forks",
    testTimeout: 600_000,
    hookTimeout: 600_000,
  },
});
