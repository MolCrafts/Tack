/**
 * Constraint C1 (docs/specs/paper-plugins.md §1.3): the paper plugins never
 * mention the host's storage backend. Equivalent to
 * `rg -i molab packages/{paper-core,taskforge}`, minus node_modules;
 * any hit fails the check. Host mappings live only in the spec and in Tack's
 * bundle configuration.
 */
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";

const ROOT = join(import.meta.dirname, "..");
const PACKAGES = ["paper-core", "taskforge"];
const FORBIDDEN = /molab/i;

function walk(dir: string, out: string[]): void {
  for (const entry of readdirSync(dir)) {
    if (entry === "node_modules") continue;
    const path = join(dir, entry);
    const stat = statSync(path);
    if (stat.isDirectory()) walk(path, out);
    else out.push(path);
  }
}

const hits: string[] = [];
for (const name of PACKAGES) {
  const dir = join(ROOT, "packages", name);
  if (!existsSync(dir)) continue;
  const files: string[] = [];
  walk(dir, files);
  for (const file of files) {
    if (FORBIDDEN.test(relative(ROOT, file))) hits.push(`${relative(ROOT, file)}: path`);
    const bytes = readFileSync(file);
    if (bytes.subarray(0, 8192).includes(0)) continue;
    bytes
      .toString("utf8")
      .split("\n")
      .forEach((line, index) => {
        if (FORBIDDEN.test(line)) hits.push(`${relative(ROOT, file)}:${index + 1}: ${line.trim().slice(0, 120)}`);
      });
  }
}
if (hits.length > 0) {
  process.stderr.write(`C1 violated: "molab" must not appear in the paper plugins:\n${hits.join("\n")}\n`);
  process.exit(1);
}
process.stdout.write(`C1 ok: no "molab" in packages/{${PACKAGES.join(",")}}\n`);
