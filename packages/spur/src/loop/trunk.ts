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
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { runProcess } from "@tack/devkit";
import { joinAdditions } from "./additions.js";
import { namesIn, pathsIn } from "./complaints.js";
import { git, must, repository, worktrees } from "./git.js";
import type { ResourcePoint } from "./pareto.js";

export interface Ran {
  ok: boolean;
  /** The end of what it printed, and where all of it is. */
  output: string;
  /** The failures it named in lines of their own, `failing: <name>`; undefined when a command that failed named none: then only an agent can tell what it was. */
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

/** A branch merged on trial. `joined`: shared files in which both sides only added, and both additions were kept. */
export interface Joined {
  branch: string;
  commit: string;
  joined: string[];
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
    else await must(cwd, "worktree", "add", "-B", branch, path, target);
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

  const refusal = async (dir: string, branch: string, output: string): Promise<Refused> => {
    const files = rows(await must(dir, "diff", "--name-only", "--diff-filter=U"));
    const standing = files.length === 0 ? [] : rows(await must(dir, "ls-tree", "-r", "--name-only", "HEAD", "--", ...files));
    return { branch, files, standing, output: output.slice(-TAIL) };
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
    return (await git(dir, "commit", "--no-edit")).code === 0 ? files : undefined;
  };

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

    /** Put the merge worktree on the target branch and merge these into it, one after another. `inside` were in it before. */
    async gather(branches: readonly string[]): Promise<{ merged: Joined[]; inside: string[]; refused: Refused[] }> {
      const dir = await queue();
      await must(dir, "reset", "--hard", target);
      const start = await must(dir, "rev-parse", "HEAD");
      const [merged, inside, refused]: [Joined[], string[], Refused[]] = [[], [], []];
      for (const branch of branches) {
        if (await contains(start, branch)) {
          inside.push(branch);
          continue;
        }
        const before = await must(dir, "rev-parse", "HEAD");
        const { code, out } = await git(dir, "-c", "merge.conflictStyle=diff3", "merge", "--no-ff", "-m", `Merge branch '${branch}' into ${target}`, branch);
        const joined = code === 0 ? [] : await join3(dir);
        if (joined !== undefined) merged.push({ branch, commit: await must(dir, "rev-parse", "HEAD"), joined });
        else {
          refused.push(await refusal(dir, branch, out));
          await must(dir, "reset", "--hard", before);
        }
      }
      return { merged, inside, refused };
    },

    /** Undo this merge on top of the target branch, in the merge worktree; a refusal leaves nothing. */
    async revert(merge: string): Promise<Refused | undefined> {
      const dir = await queue();
      await must(dir, "reset", "--hard", target);
      const { code, out } = await git(dir, "revert", "--no-edit", "-m", "1", merge);
      if (code === 0) return undefined;
      const refused = await refusal(dir, merge, out);
      await must(dir, "reset", "--hard", target);
      // Taken out before: there was nothing left to undo.
      return refused.files.length === 0 && (await undone(merge)) !== undefined ? undefined : refused;
    },

    /** The quick check: of the merge worktree, or of an item's own. What passed it is not checked again unchanged. */
    async check(worktree?: string): Promise<Ran> {
      const dir = worktree ?? (await queue());
      const base = await must(dir, "merge-base", target, "HEAD");
      const clean = (await must(dir, "status", "--porcelain")) === "";
      const same = await must(dir, "rev-parse", "HEAD^{tree}", `${base}^{tree}`);
      if (clean && passed.has(same)) return { ok: true, output: "" };
      const ran = await run("build", commands.check, dir, base, worktree === undefined ? "merge-check" : `check-${worktree.replace(/[^\w.-]+/g, "-").slice(-80)}`);
      if (ran.ok && clean) passed.add(same);
      return ran;
    },

    /** Which one of these merges a failed check speaks of: most of the files and names in its errors are in no other. */
    async suspect(output: string, merges: readonly string[]): Promise<string | undefined> {
      const brought = await Promise.all(
        merges.map(async (merge) => {
          const added = rows(await must(cwd, "diff", "-U0", `${merge}^1`, merge)).filter((line) => line.startsWith("+")).join("\n");
          return { merge, votes: 0, files: rows(await must(cwd, "diff", "--name-only", `${merge}^1`, merge)), words: new Set(added.match(/\w{8,}/g)) };
        }),
      );
      const vote = (has: (one: (typeof brought)[number]) => boolean) => {
        const [one, ...more] = brought.filter(has);
        if (one !== undefined && more.length === 0) one.votes += 1;
      };
      for (const path of pathsIn(output)) vote(({ files }) => files.some((file) => path === file || path.endsWith(`/${file}`)));
      for (const name of namesIn(output)) vote(({ words }) => words.has(name));
      const [first, second] = brought.sort((a, b) => b.votes - a.votes);
      return first!.votes > second!.votes ? first!.merge : undefined;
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
      const merges = rows(await must(cwd, "rev-list", "--merges", "--first-parent", "--parents", `${tip}..${target}`));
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
      const red = (await Promise.all(commands.suites.map((command, i) => run("test", command, dir, base, `suite-${i + 1}`)))).filter(({ ok }) => !ok);
      if (red.length === 0) await must(cwd, "update-ref", `refs/heads/${prefix}green`, commit);
      const failing = red.every((one) => one.failing !== undefined) ? red.flatMap((one) => one.failing!) : undefined;
      return { ok: red.length === 0, output: red.map((one) => one.output).join("\n\n"), failing };
    },

    /** Where the suites run: the last tested commit is checked out there. */
    suiteTree: () => own("suite"),
  };
}
