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
import { spawn, execFile } from "node:child_process";
import { createWriteStream, existsSync, mkdirSync, readFileSync } from "node:fs";
import { realpath } from "node:fs/promises";
import { dirname, join } from "node:path";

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

export interface Trunk {
  /** Put the merge worktree on the target branch and merge these into it, one after another. `inside` were in it before. */
  gather(branches: readonly string[]): Promise<{ merged: { branch: string; commit: string }[]; inside: string[]; refused: Refused[] }>;
  /** Undo these merges on top of the target branch, in the merge worktree; a refusal leaves nothing. */
  revert(merge: string): Promise<Refused | undefined>;
  /** The quick check: of the merge worktree, or of an item's own. */
  check(worktree?: string): Promise<Ran>;
  /** Move the target branch to what the merge worktree holds; false when it has moved meanwhile. */
  land(): Promise<boolean>;
  /** The newest commit of the target branch. */
  head(): Promise<string>;
  /** The complete suites, all at once, on this commit. When all pass it is the green one. */
  test(commit: string): Promise<Ran>;
  /** The last commit that passed the suites. */
  green(): Promise<string | undefined>;
  /** Where the suites run: the last tested commit is checked out there. */
  suiteTree(): Promise<string>;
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

export function trunk(cwd: string, commands: MergeCommands, names: { target: string; prefix: string }, signal: AbortSignal): Trunk {
  const { target, prefix } = names;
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

  const run = (command: string, dir: string, base: string, log: string): Promise<Ran> =>
    new Promise((resolve) => {
      mkdirSync(scratch, { recursive: true });
      const path = join(scratch, `${log}.log`);
      const file = createWriteStream(path);
      // A group of its own: what the command started ends with it.
      const child = spawn("bash", ["-c", command], { cwd: dir, env: { ...process.env, TACK_BASE: base }, stdio: ["ignore", "pipe", "pipe"], detached: true });
      const stop = () => {
        try {
          process.kill(-child.pid!, "SIGTERM");
        } catch {
          // It has ended already.
        }
      };
      const timer = setTimeout(stop, LIMIT);
      child.stdout.pipe(file, { end: false });
      child.stderr.pipe(file, { end: false });
      signal.addEventListener("abort", stop, { once: true });
      const end = (ok: boolean, note = "") => {
        clearTimeout(timer);
        signal.removeEventListener("abort", stop);
        file.end(note, () => resolve(ok ? { ok, output: "" } : { ok, output: failed(command, path), failing: named(path) }));
      };
      child.once("error", (error) => end(false, String(error)));
      child.once("close", (code, by) => end(code === 0, by === null ? "" : `\nstopped by ${by}`));
    });

  const refusal = async (dir: string, branch: string, output: string): Promise<Refused> => {
    const files = (await git(dir, "diff", "--name-only", "--diff-filter=U")).out.split("\n").filter(Boolean);
    const standing = files.length === 0 ? [] : (await git(dir, "ls-tree", "-r", "--name-only", "HEAD", "--", ...files)).out.split("\n").filter(Boolean);
    return { branch, files, standing, output: output.slice(-TAIL) };
  };

  return {
    async gather(branches) {
      const dir = await own("merge-queue");
      await must(dir, "reset", "--hard", target);
      const start = await must(dir, "rev-parse", "HEAD");
      const merged: { branch: string; commit: string }[] = [];
      const inside: string[] = [];
      const refused: Refused[] = [];
      for (const branch of branches) {
        if (await contains(start, branch)) {
          inside.push(branch);
          continue;
        }
        const before = await must(dir, "rev-parse", "HEAD");
        const { code, out } = await git(dir, "merge", "--no-ff", "-m", `Merge branch '${branch}' into ${target}`, branch);
        if (code === 0) merged.push({ branch, commit: await must(dir, "rev-parse", "HEAD") });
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
      return refused;
    },
    async check(worktree) {
      const dir = worktree ?? (await own("merge-queue"));
      const base = await must(dir, "merge-base", target, "HEAD");
      return run(commands.check, dir, base, worktree === undefined ? "merge-check" : `check-${worktree.replace(/[^\w.-]+/g, "-").slice(-80)}`);
    },
    async land() {
      const commit = await must(await own("merge-queue"), "rev-parse", "HEAD");
      const home = await treeOf(target);
      const { code } = home === undefined ? await git(cwd, "fetch", ".", `${commit}:refs/heads/${target}`) : await git(home, "merge", "--ff-only", commit);
      return code === 0;
    },
    head: () => must(cwd, "rev-parse", target),
    async test(commit) {
      const dir = await own("suite");
      await must(dir, "reset", "--hard", commit);
      const base = await this.green();
      const all = await Promise.all(commands.suites.map((command, i) => run(command, dir, base ?? commit, `suite-${i + 1}`)));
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
