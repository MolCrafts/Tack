import { defineConfig } from "@rslib/core";

export default defineConfig({
  lib: [
    {
      format: "esm",
      syntax: "es2024",
      bundle: false,
      dts: false,
      source: {
        entry: { index: ["./src/**/*.ts"] },
        // `@Remote` is a standard (TC39) method decorator.
        decorators: { version: "2022-03" },
      },
      output: { target: "node", externals: [/^@deepseek-ai\//, /^@tack\//, /^zod/] },
    },
  ],
  // The typert step writes lib/typert.host.js before this build; keep it.
  output: { distPath: { root: "./lib" }, cleanDistPath: false },
});
