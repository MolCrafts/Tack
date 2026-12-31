/**
 * The target branch: how finished branches get into it, and which of its
 * commits passed everything. Git and the project's own two commands
 * (`merge.check` and `merge.suites`) do it; no agent does.
 *
 * Merging and testing are apart. Branches are combined two by two, all pairs at
 * once and without a check; what comes of it goes in after one quick check, and
 * the complete suites follow on the target branch itself, one commit at a time,
 * while more branches are combined. The last commit that passed them
 * is the branch `<prefix>green`: new work starts there, and only it may be published.
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runProcess } from "@tack/devkit";
import { joinAdditions } from "./additions.js";
import { git, must, repository, worktrees } from "./git.js";
import type { ResourcePoint } from "./pareto.js";

export interface Ran {
  ok: boolean;
  /** The end of what it printed, and where all of it is. */
  output: string;
  /** The failures it named in lines of their own, `failing: <name>`; undefined when a command that failed named none: then only an agent can tell what it was. */
  failing?: string[];
}

/** Git did not combine two commits: the files in conflict, or what git said. */
export interface Refused {
  files: string[];
  /** Those of them the target branch still has: a file it split or removed conflicts once more with every older branch. */
  standing: string[];
  output: string;
}

/** Two commits combined. `joined`: shared files in which both sides only added, and both additions were kept. */
export interface Combined {
  commit: string;
  joined: string[];
}

/** Two commits that do not combine by themselves: the merge waits in a worktree of its own, `dir`, for somebody to settle it. */
export interface Stopped extends Refused {
  dir: string;
}

/** A commit on the target branch that this run did not bring there. */
export interface Direct {
  commit: string;
  author: string;
  subject: string;
}

/** What became of the target branch: it took the commit, somebody moved it meanwhile, or git would not move it and said why. */
export type Landing = "landed" | "moved" | { refused: string };

export type Trunk = ReturnType<typeof trunk>;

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
const rows = (text: string) => text.split("\n").filter(Boolean);

export function trunk(cwd: string, commands: MergeCommands, { target, prefix, shared = [], sizes }: { target: string; prefix: string; shared?: readonly string[]; sizes?: JobSizes }, signal: AbortSignal) {
  /** The trees that passed the quick check, each with the tree it was compared with. */
  const passed = new Set<string>();
  /** Commits of the target branch that this run put there. */
  const landed = new Set<string>();
  const { contains, head: headOf } = repository(cwd);
  const scratch = join(cwd, ".tack", "tmp");
  mkdirSync(scratch, { recursive: true });

  const present = async () => (await worktrees(cwd)).filter(({ path }) => existsSync(path));
  const treeOf = async (branch: string) => (await present()).find((tree) => tree.branch === branch)?.path;
  /** The worktree of one of the run's own branches; it stays, so its builds go on. */
  const own = async (name: string): Promise<string> => {
    const branch = `${prefix}${name}`;
    const found = await treeOf(branch);
    if (found !== undefined) return found;
    await git(cwd, "worktree", "prune");
    const path = join(scratch, name);
    // The agent that looks for a culprit checks out other commits there: it is put back on its branch.
    if (existsSync(path) && (await present()).some((tree) => tree.path === realpathSync(path))) await must(path, "checkout", "--force", "-B", branch, target);
    else {
      // Taking it away was cut off: git does not know it any more, and its files are still there.
      rmSync(path, { recursive: true, force: true });
      await must(cwd, "worktree", "add", "-B", branch, path, target);
    }
    return path;
  };
  const queue = () => own("merge-queue");

  const run = async (kind: "build" | "test", command: string, dir: string, base: string, log: string): Promise<Ran> => {
    const path = join(scratch, `${log}.log`);
    const asked = sizes?.ask(kind);
    const { code, stopped } = await runProcess(["bash", "-c", 'exec >"$1" 2>&1; eval "$2"', "bash", path, command], { cwd: dir, env: { ...process.env, TACK_BASE: base, ...(asked && { TACK_CPUS: String(asked.cpus), TACK_MEMORY_GIB: String(asked.memory_gib) }) }, timeoutMs: LIMIT, signal });
    if (code === null) appendFileSync(path, `\nstopped: ${stopped ?? "by a signal"}`);
    const said = readFileSync(path, "utf8");
    if (asked !== undefined && stopped === undefined) sizes!.tell(kind, log, asked, said);
    if (code === 0 && stopped === undefined) return { ok: true, output: "" };
    const failing = [...said.matchAll(/^failing: (.+)$/gm)].map(([, name]) => name!.trim());
    // Its last words first: they are what a log line shows.
    const output = `${rows(said).at(-1) ?? "it said nothing"}\n$ ${command}\n${said.length > TAIL ? "… " : ""}${said.slice(-TAIL)}\n(all of it: ${path})`;
    return { ok: false, output, ...(failing.length > 0 && { failing }) };
  };

  const refusal = async (dir: string, output: string): Promise<Refused> => {
    const files = rows(await must(dir, "diff", "--name-only", "--diff-filter=U"));
    const standing = files.length === 0 ? [] : rows(await must(cwd, "ls-tree", "-r", "--name-only", target, "--", ...files));
    return { files, standing, output: output.slice(-TAIL) };
  };

  /** A worktree for one step of an agent, on this commit; `cleared` takes it away. */
  const scratchAt = async (name: string, commit: string): Promise<string> => {
    // Left by a step that was cut off: half a merge, files git does not know, a lock.
    const path = join(scratch, name);
    if (existsSync(path)) {
      await cleared(path);
      rmSync(path, { recursive: true, force: true });
    }
    const dir = await own(name);
    await must(dir, "reset", "--hard", commit);
    return dir;
  };
  const cleared = async (dir: string): Promise<void> => {
    const branch = (await present()).find(({ path }) => path === realpathSync(dir))?.branch;
    await git(cwd, "worktree", "remove", "--force", dir);
    // Not `branch -D`: that locks the config, and several of these are cleared at once.
    if (branch !== undefined) await git(cwd, "update-ref", "-d", `refs/heads/${branch}`);
  };
  /** How an agent settled a conflict is kept by git, and used where the same one comes again. */
  const REMEMBER = ["-c", "merge.conflictStyle=diff3", "-c", "rerere.enabled=true", "-c", "rerere.autoupdate=true"];
  /** What is staged there becomes a commit, and the commit checked out is said. The project's hooks are its check's business. */
  const commitIn = async (dir: string, message: string): Promise<string> => {
    const merging = (await git(dir, "rev-parse", "--verify", "--quiet", "MERGE_HEAD")).code === 0;
    if (merging) await must(dir, ...REMEMBER, "commit", "--no-verify", "--no-edit");
    else if ((await git(dir, "diff", "--cached", "--quiet")).code !== 0) await must(dir, "commit", "--no-verify", "-m", message);
    return must(dir, "rev-parse", "HEAD");
  };

  /** Settle a merge that stopped, where all that is in conflict are shared files and both sides only added to them. */
  const join3 = async (dir: string): Promise<string[] | undefined> => {
    const versions = (await must(dir, "ls-files", "-u", "-z")).split("\0").filter(Boolean).map((line) => line.slice(line.indexOf("\t") + 1));
    const files = [...new Set(versions)];
    // Without three versions one side added, removed or renamed the file itself.
    if (files.length === 0 || versions.length !== 3 * files.length || !files.every((path) => shared.includes(path))) return undefined;
    const settled = files.map((path) => joinAdditions(readFileSync(join(dir, path), "utf8")));
    if (settled.includes(undefined)) return undefined;
    files.forEach((path, i) => writeFileSync(join(dir, path), settled[i]!));
    await must(dir, "add", "--", ...files);
    return files;
  };

  /** What a check of this commit looked at: its files, and those it was compared with. */
  const compared = (commit: string, base: string, dir = cwd) => must(dir, "rev-parse", `${commit}^{tree}`, `${base}^{tree}`);

  /** The newest commit of the target branch. */
  const head = () => must(cwd, "rev-parse", target);

  /** The last commit that passed the suites. A target branch that was moved elsewhere has none any more. */
  const green = async (): Promise<string | undefined> => {
    const at = await headOf(`${prefix}green`);
    return at !== undefined && (await contains(target, at)) ? at : undefined;
  };

  /** The commit of the target branch that took this merge out of it again. */
  const undone = async (merge: string): Promise<string | undefined> =>
    rows(await must(cwd, "log", "-1", "--format=%H", "--fixed-strings", `--grep=This reverts commit ${merge}`, `${merge}..${target}`))[0];

  return {
    head,
    green,
    undone,

    /** Combine two commits, in git's store: no worktree, no check, and as many at once as wanted. Undefined when they conflict. */
    async combine(left: string, right: string, message: string): Promise<string | undefined> {
      const { code, out } = await git(cwd, "merge-tree", "--write-tree", "--name-only", "--no-messages", left, right);
      return code === 0 ? must(cwd, "commit-tree", rows(out)[0]!, "-p", left, "-p", right, "-m", message) : undefined;
    },

    /** Two commits that conflict, merged in a worktree of their own: what git still settles there by itself, or where it stopped. */
    async open(left: string, right: string, message: string): Promise<Combined | Stopped> {
      const [one, two] = [await must(cwd, "rev-parse", left), await must(cwd, "rev-parse", right)];
      const dir = await scratchAt(`join-${one.slice(0, 9)}-${two.slice(0, 9)}`, one);
      const said = await git(dir, ...REMEMBER, "merge", "--no-ff", "--no-commit", "-m", message, two);
      const joined = await join3(dir);
      const settled = joined !== undefined || rows(await must(dir, "ls-files", "-u")).length === 0;
      if (!settled) return { dir, ...(await refusal(dir, said.out)) };
      // Not even begun: git names no file, and there is nothing to settle.
      if ((await git(dir, "rev-parse", "--verify", "--quiet", "MERGE_HEAD")).code !== 0) throw new Error(`git merge ${two} (in ${dir}): ${said.out.trim().slice(-TAIL)}`);
      const commit = await commitIn(dir, message);
      await cleared(dir);
      return { commit, joined: joined ?? [] };
    },

    /** A worktree in which an agent mends this commit. */
    bench: (commit: string) => scratchAt(`mend-${commit.slice(0, 9)}`, commit),

    /** What an agent left there as a commit that holds all of these; undefined when something is still in conflict or was left out. The worktree goes. */
    async seal(dir: string, message: string, files: readonly string[], holds: readonly string[]): Promise<string | undefined> {
      try {
        await must(dir, "add", "-u");
        const marked = files.length > 0 && (await git(dir, "grep", "--cached", "-lE", "^(<{7}|[|]{7}|>{7})( |$)", "--", ...files)).code === 0;
        if (marked) return undefined;
        const commit = await commitIn(dir, message);
        for (const one of holds) if (!(await contains(commit, one))) return undefined;
        return commit;
      } finally {
        await cleared(dir);
      }
    },

    /** Put the merge worktree on this commit: it is what `check` looks at and `land` brings. */
    async stand(commit: string): Promise<void> {
      await must(await queue(), "reset", "--hard", commit);
    },

    /** Undo this merge on top of the target branch, in the merge worktree; a refusal leaves nothing. */
    async revert(merge: string): Promise<Refused | undefined> {
      const dir = await queue();
      await must(dir, "reset", "--hard", target);
      const { code, out } = await git(dir, "revert", "--no-edit", "-m", "1", merge);
      if (code === 0) return undefined;
      const refused = await refusal(dir, out);
      await must(dir, "reset", "--hard", target);
      // Taken out before: there was nothing left to undo.
      return refused.files.length === 0 && (await undone(merge)) !== undefined ? undefined : refused;
    },

    /** The quick check: of the merge worktree, or of an item's own. What passed it is not checked again unchanged. */
    async check(worktree?: string): Promise<Ran> {
      const dir = worktree ?? (await queue());
      const base = await must(dir, "merge-base", target, "HEAD");
      const clean = (await must(dir, "status", "--porcelain")) === "";
      const same = await compared("HEAD", base, dir);
      if (clean && passed.has(same)) return { ok: true, output: "" };
      const ran = await run("build", commands.check, dir, base, worktree === undefined ? "merge-check" : `check-${worktree.replace(/[^\w.-]+/g, "-").slice(-80)}`);
      if (ran.ok && clean) passed.add(same);
      return ran;
    },

    /** What others put on the target branch since this commit, newest first. */
    async direct(since: string): Promise<Direct[]> {
      const said = rows(await must(cwd, "log", "--first-parent", "--format=%H%x09%an%x09%s", `${since}..${target}`));
      return said.map((line) => line.split("\t")).map(([commit, author, ...subject]) => ({ commit: commit!, author: author!, subject: subject.join(" ") })).filter(({ commit }) => !landed.has(commit));
    },

    /** The merge commit that brought this branch, as it is now, into the target branch. */
    async mergeOf(branch: string): Promise<string | undefined> {
      const tip = await headOf(branch);
      if (tip === undefined) return undefined;
      // Oldest first: it was put on the target branch itself before anything else was combined with it.
      const merges = rows(await must(cwd, "rev-list", "--reverse", "--topo-order", "--merges", "--parents", `${tip}..${target}`));
      return merges.map((line) => line.split(" ")).find(([, , ...others]) => others.includes(tip))?.[0];
    },

    /** Move the target branch to what the merge worktree holds. */
    async land(): Promise<Landing> {
      const commit = await must(await queue(), "rev-parse", "HEAD");
      const mine = rows(await must(cwd, "rev-list", "--first-parent", `${target}..${commit}`));
      const home = await treeOf(target);
      const { code, out } = home === undefined ? await git(cwd, "fetch", ".", `${commit}:refs/heads/${target}`) : await git(home, "merge", "--ff-only", commit);
      if (code === 0) {
        for (const one of mine) landed.add(one);
        return "landed";
      }
      // Built on the newest commit there, it could have gone in: then something else is in the way.
      return (await contains(commit, target)) ? { refused: out.trim().slice(-TAIL) } : "moved";
    },

    /** What decides whether git moves the target branch: another answer says that it is worth trying again. */
    async state(): Promise<string> {
      const home = await treeOf(target);
      if (home === undefined) return head();
      const lock = resolve(home, await must(home, "rev-parse", "--git-path", "index.lock"));
      return [home, await head(), existsSync(lock), await must(home, "status", "--porcelain")].join("\n");
    },

    /** The complete suites, all at once, on this commit. When all pass it is the green one. */
    async test(commit: string): Promise<Ran> {
      const dir = await own("suite");
      await must(dir, "reset", "--hard", commit);
      const base = (await green()) ?? commit;
      // Where the suites are the quick check, what just passed that against the last green commit has passed them.
      const known = commands.suites.every((one) => one === commands.check) && passed.has(await compared(commit, base));
      const red = known ? [] : (await Promise.all(commands.suites.map((command, i) => run("test", command, dir, base, `suite-${i + 1}`)))).filter(({ ok }) => !ok);
      if (red.length === 0) await must(cwd, "update-ref", `refs/heads/${prefix}green`, commit);
      const failing = red.every((one) => one.failing !== undefined) ? red.flatMap((one) => one.failing!) : undefined;
      return { ok: red.length === 0, output: red.map((one) => one.output).join("\n\n"), failing };
    },

    /** Where the suites run: the last tested commit is checked out there. */
    suiteTree: () => own("suite"),
  };
}
