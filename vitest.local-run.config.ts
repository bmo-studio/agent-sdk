import { defineConfig } from "vitest/config";

// The kill scenarios against `wrangler dev`: slow and needs a free port, so it is not part of `npm test`.
export default defineConfig({
  test: {
    name: "local-run",
    include: ["test/local-run/*.local.ts"],
    testTimeout: 180_000,
    hookTimeout: 30_000,
    fileParallelism: false,
  },
});
