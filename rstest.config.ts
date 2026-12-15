import { defineConfig } from "@rstest/core";

export default defineConfig({
  include: ["tests/unit/**/*.test.ts"],
  testEnvironment: "node",
  // `@tack/attach` declares its Remote methods with standard (TC39) decorators.
  source: { decorators: { version: "2022-03" } },
  testTimeout: 30_000,
});
