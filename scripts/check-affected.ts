/**
 * Pre-push affected-only verification: builds only touched workspace packages
 * and runs only the matching unit tests instead of running the full suite or
 * Playwright browser tests on every push.
 *
 * Usage:
 *   node scripts/check-affected.ts [--base <ref>]
 */
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");

function baseRef(argv: readonly string[]): string | undefined {
  const flag = argv.indexOf("--base");
  if (flag >= 0 && argv[flag + 1]) return argv[flag + 1];
  for (const candidate of ["@{upstream}", "origin/dev", "origin/master", "HEAD~1"]) {
    const check = spawnSync("git", ["rev-parse", "--verify", "--quiet", candidate], { cwd: ROOT, stdio: "ignore" });
    if (check.status === 0) return candidate;
  }
  return undefined;
}

function changedFiles(base: string | undefined): string[] {
  const args = base ? ["diff", "--name-only", `${base}...HEAD`] : ["diff", "--cached", "--name-only"];
  try {
    return execFileSync("git", args, { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean);
  } catch {
    return [];
  }
}

const base = baseRef(process.argv.slice(2));
const changed = changedFiles(base);
if (changed.length === 0) process.exit(0);

const codeChanged = changed.filter((f) => /^(?:packages|bundles|scripts|tests)\//.test(f) || /^package(?:-lock)?\.json$|^tsconfig/.test(f));
if (codeChanged.length === 0) {
  console.log("pre-push: docs/config-only change; skipping affected build & tests");
  process.exit(0);
}

const touchedPackages = new Set<string>();
const directTests = new Set<string>();
let globalChange = false;

for (const file of codeChanged) {
  const pkg = /^packages\/([^/]+)\//.exec(file)?.[1];
  if (pkg !== undefined) touchedPackages.add(pkg);
  else if (/^tests\/unit\/.+\.test\.ts$/.test(file)) directTests.add(file);
  else if (/^(?:package\.json|tsconfig|scripts\/)/.test(file)) globalChange = true;
}

// Build only touched workspaces (or all when root config/scripts changed).
if (globalChange || touchedPackages.has("devkit") || touchedPackages.has("harness") || touchedPackages.has("lab")) {
  const res = spawnSync("npm", ["run", "-s", "build"], { cwd: ROOT, stdio: "inherit" });
  if (res.status !== 0) process.exit(res.status ?? 1);
} else {
  for (const pkg of touchedPackages) {
    if (!existsSync(join(ROOT, "packages", pkg, "package.json"))) continue;
    const res = spawnSync("npm", ["run", "-s", "build", "-w", `packages/${pkg}`, "--if-present"], { cwd: ROOT, stdio: "inherit" });
    if (res.status !== 0) process.exit(res.status ?? 1);
  }
}

// Map touched packages to their corresponding unit tests.
const allTests = readdirSync(join(ROOT, "tests", "unit"))
  .filter((name) => name.endsWith(".test.ts"))
  .map((name) => `tests/unit/${name}`);

const selected = new Set<string>(directTests);
for (const pkg of touchedPackages) {
  for (const test of allTests) {
    const baseName = test.slice("tests/unit/".length);
    if (baseName === `${pkg}.test.ts` || baseName.startsWith(`${pkg}-`)) selected.add(test);
  }
}

if (selected.size === 0) {
  console.log(`pre-push: built ${touchedPackages.size} affected package(s); no matching unit tests to run`);
  process.exit(0);
}

const runList = [...selected].sort();
console.log(`pre-push: running ${runList.length} affected test file(s): ${runList.join(", ")}`);
const testRes = spawnSync("npx", ["rstest", "run", ...runList], { cwd: ROOT, stdio: "inherit" });
process.exit(testRes.status ?? 1);
