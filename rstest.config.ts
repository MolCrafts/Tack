import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig } from "@rstest/core";

// Everything the tests put in the temporary directory is in one place, gone when they are.
const scratch = mkdtempSync(join(tmpdir(), "unit-tests-"));
process.env.TMPDIR = scratch;
process.on("exit", () => rmSync(scratch, { recursive: true, force: true }));

export default defineConfig({
  include: ["tests/unit/**/*.test.ts"],
  testEnvironment: "node",
  // `@tack/attach` declares its Remote methods with standard (TC39) decorators.
  source: { decorators: { version: "2022-03" } },
  testTimeout: 30_000,
});
