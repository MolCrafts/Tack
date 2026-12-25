// Bundle a viewer inside DSH's React factory. From a package after rslib build,
// run node ../../scripts/plugin-viewers/build.mjs <plugin>.
import { build } from "esbuild";
import { readFileSync } from "node:fs";

const { name } = JSON.parse(readFileSync("package.json", "utf8"));
if (name !== "@tack/" + process.argv[2]) throw new Error("Viewer and package must match");
await build({
  entryPoints: ["client/client.js"],
  outfile: "lib/client.js",
  format: "iife",
  globalName: "Viewer",
  bundle: true,
  loader: { ".css": "text", ".svg": "dataurl" },
  target: "es2023",
  banner: {
    js: `window.__ModuleLoader__.load({ id: ${JSON.stringify(name)}, factory(require) { const React = require("react");`,
  },
  footer: { js: "return Viewer.default; }});" },
});
