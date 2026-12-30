import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["apps/**/*.test.{ts,tsx}", "packages/**/*.test.ts", "infra/**/*.test.ts"],
    exclude: ["**/node_modules/**", "**/dist/**"],
    // Many a test starts a panel or two, and the machine that runs the checks takes its time over it.
    testTimeout: 15_000,
    expect: { poll: { timeout: 5_000 } },
  },
});
