/** The Codex release this package runs: the package-local `@openai/codex`, independent of `PATH`. */
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";

const require = createRequire(import.meta.url);
const codexManifestPath = require.resolve("@openai/codex/package.json");
const codexManifest = JSON.parse(readFileSync(codexManifestPath, "utf8")) as { version: string; bin: { codex: string } };

/** The Codex release this provider runs. */
export const CODEX_VERSION = codexManifest.version;

/** The app-server command: the package-local Codex, independent of `PATH`. */
export function appServerArgv(): string[] {
  return [process.execPath, resolve(dirname(codexManifestPath), codexManifest.bin.codex), "app-server", "--stdio"];
}

/** The package-local Codex executable (a Node script with a shebang). */
export function codexBinary(): string {
  return resolve(dirname(codexManifestPath), codexManifest.bin.codex);
}
