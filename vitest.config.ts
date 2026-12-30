import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    globalSetup: ["./tests/harness/global-setup.ts"],
    fileParallelism: false,
  },
});
