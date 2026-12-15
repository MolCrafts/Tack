import { defineConfig } from "@rslib/core";

// The browser module is plain JavaScript over DSH's React (client/client.js), copied as is.

export default defineConfig({
  lib: [
    {
      format: "esm",
      syntax: "es2024",
      bundle: false,
      dts: false,
      source: { entry: { index: ["./src/**/*.ts"] } },
      output: { target: "node", externals: [/^@deepseek-ai\//, /^@tack\//, /^zod/] },
    },
  ],
  output: { distPath: { root: "./lib" }, cleanDistPath: true, copy: [{ from: "./client/client.js", to: "client.js" }] },
});
