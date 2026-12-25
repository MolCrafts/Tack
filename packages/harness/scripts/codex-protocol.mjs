#!/usr/bin/env node
/**
 * Regenerate `src/codex/protocol/` from the installed Codex's own app-server
 * types: the one copy in Tack, used by the harness, `@tack/codex` and the
 * superagent.
 *
 * `codex app-server generate-ts` emits the whole protocol (hundreds of files);
 * only the transitive closure of the types Tack uses is kept, with import
 * specifiers made ESM-explicit. Run after bumping `@openai/codex` in
 * packages/codex:
 *   node packages/harness/scripts/codex-protocol.mjs
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const packageDir = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const out = join(packageDir, "src", "codex", "protocol");
// @tack/codex owns the Codex dependency.
const codexPackage = createRequire(join(packageDir, "..", "codex", "package.json")).resolve("@openai/codex/package.json");
const manifest = JSON.parse(readFileSync(codexPackage, "utf8"));
const codexBin = resolve(dirname(codexPackage), manifest.bin.codex);

/** Entry types: exactly what the harness's sources import; everything they reference is kept. */
const ROOTS = ["app-server.ts", "harness.ts"].flatMap((file) =>
  [...readFileSync(join(packageDir, "src", "codex", file), "utf8").matchAll(/from "\.\/protocol\/([^"]+)\.js"/g)].map((match) => match[1]),
);

const generated = mkdtempSync(join(tmpdir(), "codex-protocol-"));
try {
  execFileSync(process.execPath, [codexBin, "app-server", "generate-ts", "--out", generated], { stdio: "inherit" });
  const keep = new Set();
  const visit = (name) => {
    if (keep.has(name)) return;
    const file = join(generated, `${name}.ts`);
    if (!existsSync(file)) throw new Error(`codex protocol has no type ${name}`);
    keep.add(name);
    for (const match of readFileSync(file, "utf8").matchAll(/from "(\.{1,2}\/[^"]+)"/g)) {
      visit(relative(generated, resolve(dirname(file), match[1])));
    }
  };
  ROOTS.forEach(visit);
  rmSync(out, { recursive: true, force: true });
  for (const name of [...keep].sort()) {
    const target = join(out, `${name}.ts`);
    mkdirSync(dirname(target), { recursive: true });
    writeFileSync(target, readFileSync(join(generated, `${name}.ts`), "utf8").replace(/from "(\.{1,2}\/[^"]+)"/g, 'from "$1.js"'));
  }
  writeFileSync(join(out, "VERSION"), `${manifest.version}\n`);
  console.log(`codex ${manifest.version}: kept ${keep.size} protocol types in ${relative(process.cwd(), out)}`);
} finally {
  rmSync(generated, { recursive: true, force: true });
}
