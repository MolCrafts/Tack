/**
 * Ultra-fast (<50ms) static hygiene guard for staged/changed files.
 * Catches common GitHub CI killers before commit without running heavy tests:
 *   1. Accidental commit of build outputs (`packages/<pkg>/lib/`) or `.tack/`
 *   2. Unresolved git conflict markers
 *   3. Hardcoded machine paths (`/Users/<name>/` or `/home/<name>/`) in source code
 *   4. Unpinned external GitHub Actions (`uses: owner/repo@vN` instead of 40-hex SHA for non-official actions)
 *
 * Usage:
 *   node scripts/check-hygiene.ts --staged
 *   node scripts/check-hygiene.ts <file1> <file2> ...
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
const CONFLICT = /^(?:<{7} |={7}$|>{7} )/m;
const HOST_PATH = /(?:\/Users\/[A-Za-z0-9._-]+\/|\/home\/[A-Za-z0-9._-]+\/)/;
const SOURCE_FILE = /^(?:packages\/[^/]+\/(?:src|client)|scripts)\/.+\.(?:ts|tsx|js|jsx|mjs|cjs)$/;
const WORKFLOW_FILE = /^\.github\/workflows\/.+\.ya?ml$/;
const UNPINNED_USES = /^\s*-?\s*uses:\s*([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+(?:\/[^@\s]+)?)@([^\s#]+)/;

function collectFiles(argv: readonly string[]): string[] {
  if (argv.includes("--staged") || argv.length === 0) {
    const out = execFileSync("git", ["diff", "--cached", "--name-only", "--diff-filter=ACMR", "-z"], { cwd: ROOT, encoding: "utf8" });
    return out.split("\0").filter(Boolean);
  }
  return argv
    .filter((arg) => !arg.startsWith("-"))
    .map((file) => relative(ROOT, resolve(ROOT, file)))
    .filter((file) => !file.startsWith(".."));
}

const files = collectFiles(process.argv.slice(2));
const problems: string[] = [];

for (const rel of files) {
  if (rel.startsWith(".tack/") || /^packages\/[^/]+\/lib\//.test(rel)) {
    problems.push(`${rel}: generated or local runtime artifact must not be committed`);
    continue;
  }
  const abs = join(ROOT, rel);
  if (!existsSync(abs)) continue;
  let text: string;
  try {
    text = readFileSync(abs, "utf8");
  } catch {
    continue;
  }
  if (CONFLICT.test(text)) problems.push(`${rel}: unresolved git conflict marker`);
  if (SOURCE_FILE.test(rel)) {
    text.split("\n").forEach((line, i) => {
      if (HOST_PATH.test(line) && !line.trimStart().startsWith("//") && !line.trimStart().startsWith("*")) {
        problems.push(`${rel}:${i + 1}: hardcoded local machine path in source`);
      }
    });
  }
  if (WORKFLOW_FILE.test(rel)) {
    text.split("\n").forEach((line, i) => {
      const m = UNPINNED_USES.exec(line);
      if (!m) return;
      const [, action, ref] = m;
      // Allow official `actions/*` major tags (matches MolCrafts workflow policy); require SHA for third-party actions.
      if (action && ref && !action.startsWith("actions/") && !/^[0-9a-f]{40}$/i.test(ref)) {
        problems.push(`${rel}:${i + 1}: third-party action ${action}@${ref} must be pinned to a 40-char commit SHA`);
      }
    });
  }
}

if (problems.length > 0) {
  console.error(`hygiene check failed:\n${problems.map((p) => `  - ${p}`).join("\n")}`);
  process.exit(1);
}
