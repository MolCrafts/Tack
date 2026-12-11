/**
 * Constraint Q1 (docs/specs/question-plugins.md §11): the question plugin and
 * the harness layer never name a compute platform or a registry address; the
 * platform is configuration, reached only through molq. Fails on any hit of
 * the forbidden words in packages/question and packages/harness sources.
 *
 *   node scripts/check-question-neutral.ts
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const PACKAGES = ["question", "harness"];
const FORBIDDEN = /lavas|harbor\.will|codex-proxy|wisehub/i;

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules" || entry === "lib") continue;
    const path = join(dir, entry);
    if (statSync(path).isDirectory()) walk(path, out);
    else out.push(path);
  }
}

const hits: string[] = [];
for (const name of PACKAGES) {
  const files: string[] = [];
  walk(join(ROOT, "packages", name, "src"), files);
  for (const file of files) {
    readFileSync(file, "utf8").split("\n").forEach((line, index) => {
      if (FORBIDDEN.test(line)) hits.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 120)}`);
    });
  }
}
if (hits.length > 0) {
  console.error(`Q1 violated: platform names in plugin sources:\n${hits.join("\n")}`);
  process.exit(1);
}
console.log(`Q1 ok: no platform names in packages/{${PACKAGES.join(",")}}/src`);
