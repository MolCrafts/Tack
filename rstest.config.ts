import { defineConfig } from "@rstest/core";

export default defineConfig({
  include: ["tests/unit/**/*.test.ts", "tests/integration/**/*.test.ts"],
  testEnvironment: "node",
  // `@tack/attach` declares its Remote methods with standard (TC39) decorators.
  source: { decorators: { version: "2022-03" } },
  testTimeout: 120_000,
  hookTimeout: 60_000,
  // Integration tests boot the full runtime; keep them serial.
  pool: { maxWorkers: 1 },
});
