import { readFileSync } from "node:fs";
import { defineConfig } from "@rslib/core";

// The DSH browser module is loaded as a script. Embed the same SVGs used by
// the README so the installed package needs no separate asset route.
const brand = {
  symbol: "data:image/svg+xml;base64," +
    readFileSync(new URL("../../docs/assets/brand/tack-symbol.svg", import.meta.url), "base64"),
  wordmark: "data:image/svg+xml;base64," +
    readFileSync(new URL("../../docs/assets/brand/tack-wordmark.svg", import.meta.url), "base64"),
};

export default defineConfig({
  lib: [{ format: "esm", syntax: "es2024", bundle: false, dts: false }],
  source: { entry: { index: ["./src/**/*.ts"] } },
  output: {
    target: "node",
    distPath: { root: "./lib" },
    copy: [{
      from: "./client/client.js",
      to: "client.js",
      transform: (source) =>
        source.toString("utf8").replace("const brand = {};", `const brand = ${JSON.stringify(brand)};`),
    }],
  },
});
