/**
 * The target branch: how finished branches get into it, and which of its
 * commits passed everything. Git and the project's own two commands
 * (`merge.check` and `merge.suites`) do it; no agent does.
 *
 * Merging and testing are apart. A branch goes in after the quick check of the
 * merged result; the complete suites follow on the target branch itself, one
 * commit at a time, while more branches go in. The last commit that passed them
 * is the branch `<prefix>green`: new work starts there, and only it may be published.
 */
import { execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join, resolve } from "node:path";
import { finished } from "node:stream/promises";
import { runProcess } from "@tack/devkit";
import { joinAdditions } from "./additions.js";
import { namesIn, pathsIn } from "./complaints.js";
import type { ResourcePoint } from "./pareto.js";

export interface Ran {
  ok: boolean;
  /** The end of what it printed, and where all of it is. */
  output: string;
  /** The failures it named in lines of their own, `failing: <name>`; undefined when a command that failed named none. */
  failing?: string[];
}

/** A branch that did not go in: the files in conflict, or what git said. */
export interface Refused {
  branch: string;
  files: string[];
  /** Those of them the target branch still has: a file it split or removed conflicts once more with every older branch. */
  standing: string[];
  output: string;
}

/** A commit on the target branch that this run did not bring there. */
export interface Direct {
  commit: string;
  author: string;
  subject: string;
}

/** What became of the target branch: it took the commit, somebody moved it meanwhile, or git would not move it and said why. */
export type Landing = "landed" | "moved" | { refused: string };

export interface Trunk {
  /** Put the merge worktree on the target branch and merge these into it, one after another. `inside` were in it before; `joined`: shared files in which both sides only added, and both additions were kept. */
  gather(branches: readonly string[]): Promise<{ merged: { branch: string; commit: string; joined?: string[] }[]; inside: string[]; refused: Refused[] }>;
  /** The merge commit that brought this branch, as it is now, into the target branch. */
  mergeOf(branch: string): Promise<string | undefined>;
  /** The commit of the target branch that took this merge out of it again. */
  undone(merge: string): Promise<string | undefined>;
  /** Undo this merge on top of the target branch, in the merge worktree; a refusal leaves nothing. */
  revert(merge: string): Promise<Refused | undefined>;
  /** The quick check: of the merge worktree, or of an item's own. What passed it is not checked again unchanged. */
  check(worktree?: string): Promise<Ran>;
  /** Which one of these merges a failed check speaks of: most of the files and names in its errors are in no other. */
  suspect(output: string, merges: readonly string[]): Promise<string | undefined>;
  /** What others put on the target branch since this commit, newest first. */
  direct(since: string): Promise<Direct[]>;
  /** Move the target branch to what the merge worktree holds. */
  land(): Promise<Landing>;
  /** What decides whether git moves the target branch: another answer says that it is worth trying again. */
  state(): Promise<string>;
  /** The newest commit of the target branch. */
  head(): Promise<string>;
  /** The complete suites, all at once, on this commit. When all pass it is the green one. */
  test(commit: string): Promise<Ran>;
  /** The last commit that passed the suites. */
  green(): Promise<string | undefined>;
  /** Where the suites run: the last tested commit is checked out there. */
  suiteTree(): Promise<string>;
}

/** How large the jobs of the project's own commands are: asked before each, told what it printed after. */
export interface JobSizes {
  ask(kind: "build" | "test"): ResourcePoint;
  tell(kind: "build" | "test", name: string, asked: ResourcePoint, output: string): void;
}

export interface MergeCommands {
  check: string;
  suites: string[];
}

const TAIL = 6_000;
const LIMIT = 3 * 3_600_000;
const tail = (path: string) => {
  const text = readFileSync(path, "utf8");
  return `${text.length > TAIL ? "… " : ""}${text.slice(-TAIL)}\n(all of it: ${path})`;
};

/** The failures a command named, or nothing when it named none: then only an agent can tell what it was. */
const named = (path: string): string[] | undefined => {
  const names = [...readFileSync(path, "utf8").matchAll(/^failing: (.+)$/gm)].map((line) => line[1]!.trim());
  return names.length > 0 ? names : undefined;
};

/** What a failed command said: its last words first, they are what a log line shows. */
const failed = (command: string, path: string): string => {
  const said = tail(path);
  const last = said.split("\n").slice(0, -1).findLast((line) => line.trim() !== "") ?? "it said nothing";
  return `${last}\n$ ${command}\n${said}`;
};

export function trunk(cwd: string, commands: MergeCommands, names: { target: string; prefix: string; shared?: readonly string[]; sizes?: JobSizes }, signal: AbortSignal): Trunk {
  const { target, prefix, shared = [], sizes } = names;
  /** The trees that passed the quick check, each with the tree it was compared with. */
  const passed = new Set<string>();
  /** Commits of the target branch that this run put there. */
  const landed = new Set<string>();
  const git = (dir: string, ...args: string[]) =>
    new Promise<{ code: number; out: string }>((resolve) => {
      execFile("git", ["-C", dir, ...args], { timeout: 1_800_000, maxBuffer: 64 * 1024 * 1024 }, (error, out, err) => resolve({ code: error === null ? 0 : typeof error.code === "number" ? error.code : -1, out: out + (error === null ? "" : err) }));
    });
  const must = async (dir: string, ...args: string[]): Promise<string> => {
    const { code, out } = await git(dir, ...args);
    if (code !== 0) throw new Error(`git ${args.join(" ")} (in ${dir}): ${out.trim().split("\n").slice(-3).join(" ")}`);
    return out.trim();
  };
  const contains = async (commit: string, other: string) => (await git(cwd, "merge-base", "--is-ancestor", other, commit)).code === 0;

  const scratch = join(cwd, ".tack", "tmp");
  /** The worktree with this line in git's list of them: `branch refs/heads/<name>` or `worktree <path>`. */
  const listed = async (line: string): Promise<string | undefined> => {
    const entry = (await must(cwd, "worktree", "list", "--porcelain")).split("\n\n").find((one) => one.split("\n").includes(line));
    const path = entry?.split("\n")[0]?.slice("worktree ".length);
    return path !== undefined && existsSync(path) ? path : undefined;
  };
  const treeOf = (branch: string) => listed(`branch refs/heads/${branch}`);
  /** The worktree of one of the run's own branches; it stays, so its builds go on. */
  const own = async (name: string): Promise<string> => {
    const branch = `${prefix}${name}`;
    const found = await treeOf(branch);
    if (found !== undefined) return found;
    await git(cwd, "worktree", "prune");
    const path = join(scratch, name);
    mkdirSync(dirname(path), { recursive: true });
    // The agent that looks for a culprit checks out other commits there: it is put back on its branch.
    if ((await listed(`worktree ${await realpath(path).catch(() => path)}`)) !== undefined) await must(path, "checkout", "--force", "-B", branch, target);
    else await must(cwd, "worktree", "add", "-B", branch, path, target);
    return path;
  };

  const run = async (kind: "build" | "test", command: string, dir: string, base: string, log: string): Promise<Ran> => {
    signal.throwIfAborted();
    mkdirSync(scratch, { recursive: true });
    const path = join(scratch, `${log}.log`);
    const file = createWriteStream(path);
    const asked = sizes?.ask(kind);
    const written = finished(file).then(() => undefined, (error: unknown) => error as Error);
    const { code, stopped } = await runProcess(["bash", "-c", command], { cwd: dir, env: { ...process.env, TACK_BASE: base, ...(asked && { TACK_CPUS: String(asked.cpus), TACK_MEMORY_GIB: String(asked.memory_gib) }) }, timeoutMs: LIMIT, signal, maxOutput: 1, onOutput: (text) => void file.write(text) })
      .catch((error: unknown) => (file.write(String(error)), { code: 1, stopped: undefined }));
    file.end(stopped !== undefined ? `\nstopped: ${stopped}` : code === null ? "\nstopped by a signal" : "");
    const lost = await written;
    if (lost !== undefined) return { ok: false, output: `its output could not be written: ${lost.message}\n$ ${command}` };
    if (asked !== undefined && stopped === undefined) sizes!.tell(kind, log, asked, readFileSync(path, "utf8"));
    return code === 0 && stopped === undefined ? { ok: true, output: "" } : { ok: false, output: failed(command, path), failing: named(path) };
  };

  const refusal = async (dir: string, branch: string, output: string): Promise<Refused> => {
    const files = (await git(dir, "diff", "--name-only", "--diff-filter=U")).out.split("\n").filter(Boolean);
    const standing = files.length === 0 ? [] : (await git(dir, "ls-tree", "-r", "--name-only", "HEAD", "--", ...files)).out.split("\n").filter(Boolean);
    return { branch, files, standing, output: output.slice(-TAIL) };
  };

  /** Settle a merge that stopped, where all that is in conflict are shared files and both sides only added to them. */
  const join3 = async (dir: string): Promise<string[] | undefined> => {
    const stages = new Map<string, number>();
    for (const line of (await must(dir, "ls-files", "-u", "-z")).split("\0").filter(Boolean)) {
      const path = line.slice(line.indexOf("\t") + 1);
      stages.set(path, (stages.get(path) ?? 0) + 1);
    }
    const files = [...stages.keys()];
    // Without three versions one side added, removed or renamed the file itself.
    if (files.length === 0 || [...stages].some(([path, versions]) => versions !== 3 || !shared.includes(path))) return undefined;
    const settled: [string, string][] = [];
    for (const path of files) {
      const text = joinAdditions(readFileSync(join(dir, path), "utf8"));
      if (text === undefined) return undefined;
      settled.push([path, text]);
    }
    for (const [path, text] of settled) writeFileSync(join(dir, path), text);
    await must(dir, "add", "--", ...files);
    return (await git(dir, "commit", "--no-edit")).code === 0 ? files : undefined;
  };

  return {
    async gather(branches) {
      const dir = await own("merge-queue");
      await must(dir, "reset", "--hard", target);
      const start = await must(dir, "rev-parse", "HEAD");
      const merged: { branch: string; commit: string; joined?: string[] }[] = [];
      const inside: string[] = [];
      const refused: Refused[] = [];
      for (const branch of branches) {
        if (await contains(start, branch)) {
          inside.push(branch);
          continue;
        }
        const before = await must(dir, "rev-parse", "HEAD");
        const { code, out } = await git(dir, "-c", "merge.conflictStyle=diff3", "merge", "--no-ff", "-m", `Merge branch '${branch}' into ${target}`, branch);
        const joined = code === 0 ? [] : await join3(dir);
        if (joined !== undefined) merged.push({ branch, commit: await must(dir, "rev-parse", "HEAD"), ...(joined.length > 0 && { joined }) });
        else {
          refused.push(await refusal(dir, branch, out));
          await must(dir, "reset", "--hard", before);
        }
      }
      return { merged, inside, refused };
    },
    async revert(merge) {
      const dir = await own("merge-queue");
      await must(dir, "reset", "--hard", target);
      const { code, out } = await git(dir, "revert", "--no-edit", "-m", "1", merge);
      if (code === 0) return undefined;
      const refused = await refusal(dir, merge, out);
      await git(dir, "revert", "--abort");
      await must(dir, "reset", "--hard", target);
      // Taken out before: there was nothing left to undo.
      return refused.files.length === 0 && (await this.undone(merge)) !== undefined ? undefined : refused;
    },
    async check(worktree) {
      const dir = worktree ?? (await own("merge-queue"));
      const base = await must(dir, "merge-base", target, "HEAD");
      // The same files against the same base were checked a moment ago, in the item's own worktree.
      const clean = (await git(dir, "status", "--porcelain")).out.trim() === "";
      const same = `${await must(dir, "rev-parse", "HEAD^{tree}")} ${await must(dir, "rev-parse", `${base}^{tree}`)}`;
      if (clean && passed.has(same)) return { ok: true, output: "" };
      const ran = await run("build", commands.check, dir, base, worktree === undefined ? "merge-check" : `check-${worktree.replace(/[^\w.-]+/g, "-").slice(-80)}`);
      if (ran.ok && clean) passed.add(same);
      return ran;
    },
    async suspect(output, merges) {
      const votes = new Map<string, number>();
      const brought = await Promise.all(
        merges.map(async (merge) => {
          const files = (await must(cwd, "diff", "--name-only", `${merge}^1`, merge)).split("\n").filter(Boolean);
          const added = (await must(cwd, "diff", "-U0", `${merge}^1`, merge)).split("\n").filter((line) => line.startsWith("+")).join("\n");
          return { merge, files, words: new Set(added.match(/\w{8,}/g) ?? []) };
        }),
      );
      const vote = (has: (one: (typeof brought)[number]) => boolean) => {
        const [one, ...more] = brought.filter(has);
        if (one !== undefined && more.length === 0) votes.set(one.merge, (votes.get(one.merge) ?? 0) + 1);
      };
      for (const path of pathsIn(output)) vote(({ files }) => files.some((file) => path === file || path.endsWith(`/${file}`)));
      for (const name of namesIn(output)) vote(({ words }) => words.has(name));
      const [first, second] = [...votes].sort(([, a], [, b]) => b - a);
      return first !== undefined && first[1] !== second?.[1] ? first[0] : undefined;
    },
    async direct(since) {
      const said = await must(cwd, "log", "--first-parent", "--format=%H%x09%an%x09%s", `${since}..${target}`);
      return said.split("\n").filter(Boolean).map((line) => line.split("\t")).filter(([commit]) => !landed.has(commit!)).map(([commit, author = "", ...subject]) => ({ commit: commit!, author, subject: subject.join(" ") }));
    },
    async mergeOf(branch) {
      const tip = await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${branch}`);
      if (tip.code !== 0) return undefined;
      const merges = await must(cwd, "rev-list", "--merges", "--first-parent", "--parents", `${tip.out.trim()}..${target}`);
      return merges.split("\n").map((line) => line.split(" ")).find(([, , ...others]) => others.includes(tip.out.trim()))?.[0];
    },
    async undone(merge) {
      const { code, out } = await git(cwd, "log", "-1", "--format=%H", "--fixed-strings", `--grep=This reverts commit ${merge}`, `${merge}..${target}`);
      return code === 0 && out.trim() !== "" ? out.trim() : undefined;
    },
    async land() {
      const commit = await must(await own("merge-queue"), "rev-parse", "HEAD");
      const mine = await must(cwd, "rev-list", "--first-parent", `${target}..${commit}`);
      const home = await treeOf(target);
      const { code, out } = home === undefined ? await git(cwd, "fetch", ".", `${commit}:refs/heads/${target}`) : await git(home, "merge", "--ff-only", commit);
      if (code === 0) {
        for (const one of mine.split("\n")) landed.add(one);
        return "landed";
      }
      // Built on the newest commit there, it could have gone in: then something else is in the way.
      return (await contains(commit, target)) ? { refused: out.trim().slice(-TAIL) || `git ended with code ${code}` } : "moved";
    },
    async state() {
      const home = await treeOf(target);
      const at = await git(cwd, "rev-parse", target);
      if (home === undefined) return at.out;
      const lock = resolve(home, (await git(home, "rev-parse", "--git-path", "index.lock")).out.trim());
      return [home, at.out, existsSync(lock), (await git(home, "status", "--porcelain")).out].join("\n");
    },
    head: () => must(cwd, "rev-parse", target),
    async test(commit) {
      signal.throwIfAborted();
      const dir = await own("suite");
      await must(dir, "reset", "--hard", commit);
      const base = await this.green();
      const all = await Promise.all(commands.suites.map((command, i) => run("test", command, dir, base ?? commit, `suite-${i + 1}`)));
      const ok = all.every((one) => one.ok);
      if (ok) await must(cwd, "update-ref", `refs/heads/${prefix}green`, commit);
      const red = all.filter((one) => !one.ok);
      return { ok, output: red.map((one) => one.output).join("\n\n"), failing: red.some((one) => one.failing === undefined) ? undefined : red.flatMap((one) => one.failing!) };
    },
    async green() {
      const { code, out } = await git(cwd, "rev-parse", "--verify", "--quiet", `refs/heads/${prefix}green`);
      // A target branch that was moved elsewhere has no green commit any more.
      return code === 0 && (await contains(target, out.trim())) ? out.trim() : undefined;
    },
    suiteTree: () => own("suite"),
  };
}
