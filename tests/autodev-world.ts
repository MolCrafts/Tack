/** A real repository on `dev` with stubbed agents that commit, merged into by program (packages/autodev/src/loop/trunk.ts). */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { repository } from "../packages/autodev/src/loop/git.ts";
import { trunk } from "../packages/autodev/src/loop/trunk.ts";
import { happy, ITEM, type Reply, runAutodev } from "./autodev-loop.ts";

export const worlds: string[] = [];
export const clearWorlds = (): void => {
  for (const dir of worlds.splice(0)) rmSync(dir, { recursive: true, force: true });
};

/** The quick check fails where left and right are together; the complete suite where the file `bad` is. */
export const MERGE = { check: "! { test -f left && test -f right; } || { echo left and right clash; exit 1; }", suites: ["test ! -f bad || { echo 'test_total FAILED'; exit 1; }", "true"] };

export function world(files: Record<string, Record<string, string>>, answers: Record<string, (tree: string, prompt: string) => unknown> = {}, merge = MERGE) {
  const dir = mkdtempSync(join(tmpdir(), "autodev-trunk-"));
  worlds.push(dir);
  const git = (at: string, ...args: string[]) => execFileSync("git", ["-C", at, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { encoding: "utf8" }).trim();
  git(dir, "init", "-q", "-b", "dev");
  git(dir, "config", "user.name", "t");
  git(dir, "config", "user.email", "t@t");
  writeFileSync(join(dir, ".gitignore"), ".tack\n");
  writeFileSync(join(dir, "list"), "one\n");
  git(dir, "add", ".");
  git(dir, "commit", "-qm", "start");
  const treeOf = (slug: string) => join(dir, ".tack", "wt", slug);
  const commit = (slug: string, changed: Record<string, string>, message = slug) => {
    for (const [name, text] of Object.entries(changed)) writeFileSync(join(treeOf(slug), name), text);
    git(treeOf(slug), "add", "-A");
    git(treeOf(slug), "commit", "-qm", message);
  };
  const base = happy({}, Object.keys(files).map((slug) => ({ ...ITEM, slug })));
  const reply: Reply = async (prompt, label) => {
    const slug = Object.keys(files).find((one) => label.split("-").includes(one));
    const own = Object.keys(answers).find((prefix) => label.startsWith(prefix));
    if (own !== undefined) return answers[own]!(slug === undefined ? dir : treeOf(slug), prompt);
    if (label.startsWith("impl-") && slug !== undefined) {
      if (!existsSync(treeOf(slug))) {
        mkdirSync(join(dir, ".tack", "wt"), { recursive: true });
        git(dir, "worktree", "add", "-q", "-b", `autodev/${slug}`, treeOf(slug), /from (\S+)\. /.exec(prompt)?.[1] ?? "dev");
        commit(slug, files[slug]!);
      }
      return { status: "green", summary: "", worktree_path: treeOf(slug), branch: `autodev/${slug}` };
    }
    if (label.startsWith("research-")) return { status: "ok", algorithm: "a", oracle_files: "f", plan: "p", touches: Object.keys(files[slug!]!) };
    return base(prompt, label);
  };
  const signal = new AbortController().signal;
  const its = trunk(dir, merge, { target: "dev", prefix: "autodev/" }, signal);
  const run = (args: object = {}, more: Parameters<typeof runAutodev>[2] = {}) => runAutodev({ optimize_rounds: 0, max_waves: 1, agents: 4, backends: ["cpu"], merge, target_branch: "dev", ...args }, reply, { repository: repository(dir), trunk: its, ...more });
  const inDev = () => git(dir, "ls-tree", "--name-only", "dev").split("\n");
  return { dir, git: (...args: string[]) => git(dir, ...args), at: git, commit, treeOf, run, inDev, trunk: its };
}
