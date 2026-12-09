import { defineConfig } from "@rslib/core";

// Bundled: paper-core is inlined so the plugin installs as one
// package; DSH stays external (the host provides it).
export default defineConfig({
  lib: [
    {
      format: "esm",
      syntax: "es2024",
      bundle: true,
      dts: false,
      source: { entry: { index: "./src/index.ts" } },
      output: { target: "node", externals: [/^@deepseek-ai\//] },
    },
  ],
  output: { distPath: { root: "./lib" }, cleanDistPath: true },
});
