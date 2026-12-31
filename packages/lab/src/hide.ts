import { existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { writeAtomic } from "./files.js";

const COMMENT = "# Tack records (molab workspace format)";
/** `/.molab/` is what @tack/codex writes in every molab workspace (its `record.ts`). */
const RULES = ["/index.md", "/projects/", "/.molab/"];
/** What molab writes into the `.gitignore` of a workspace whose history it keeps (`workspace/history.py`): the head of its own file, or the block it adds to one that was there. */
const MOLAB_IGNORES = /^# (molab workspace history\.|Added by molab: managed rules)/mu;

const read = (path: string): string => (existsSync(path) ? readFileSync(path, "utf8") : "");

/** `text` without the rules under Tack's own comment; the same lines anywhere else are the user's. */
function withoutOurs(text: string): string {
  const kept: string[] = [];
  let ours = false;
  for (const line of text.split("\n")) {
    ours = line === COMMENT || (ours && RULES.includes(line));
    if (!ours) kept.push(line);
  }
  return kept.join("\n");
}

/** The repository's own directory, where git reads `info/exclude` for all of its worktrees; undefined where `root` is no checkout. */
function gitDirectory(root: string): string | undefined {
  const git = join(root, ".git");
  const found = statSync(git, { throwIfNoEntry: false });
  if (found === undefined || found.isDirectory()) return found && git;
  const own = /^gitdir: (.+)$/m.exec(read(git))?.[1];
  if (own === undefined) return undefined;
  const at = resolve(root, own);
  const common = resolve(at, read(join(at, "commondir")).trim() || ".");
  return existsSync(common) ? common : undefined;
}

/**
 * Keep the records out of `git status` when the workspace is itself a checkout
 * (local exclude, never committed). A workspace molab made is left alone: git
 * is its history there, and an excluded record makes molab's commits fail. What
 * an earlier version excluded in one is taken out again.
 */
export function hideRecords(root: string): void {
  const git = gitDirectory(root);
  if (git === undefined) return;
  const path = join(git, "info", "exclude");
  const text = read(path);
  if (MOLAB_IGNORES.test(read(join(root, ".gitignore")))) {
    const rest = withoutOurs(text);
    if (rest !== text) writeAtomic(path, rest);
    return;
  }
  const missing = RULES.filter((line) => !text.split("\n").includes(line));
  if (missing.length === 0) return;
  mkdirSync(join(git, "info"), { recursive: true });
  writeAtomic(path, `${text === "" || text.endsWith("\n") ? text : `${text}\n`}${COMMENT}\n${missing.join("\n")}\n`);
}
