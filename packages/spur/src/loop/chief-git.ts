/**
 * The git side of a change of Spur itself (./chief-change.ts): one checked child commit of the named local branch, in one
 * transaction. The project's merge queue may reset a worktree and take several branches together; neither is safe here.
 */
import { execFileSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { readFileSync, realpathSync } from "node:fs";
import { hostname } from "node:os";
import { isAbsolute, join } from "node:path";
import { projectDir } from "@tack/devkit";
import { checkoutOf } from "../checkout.js";
import { command } from "../core/process.js";
import { repository } from "./git.js";
import { trunk } from "./trunk.js";

export interface ChiefTarget {
  checkout: string;
  branch: string;
  check: string;
}

export function chiefTarget(value: ChiefTarget) {
  const given = Object.entries(value ?? {});
  if (given.map(([key]) => key).sort().join() !== "branch,check,checkout" || given.some(([, text]) => typeof text !== "string" || !text.trim() || text.includes("\0"))) throw new Error("chief_change needs exactly checkout, branch and check");
  const { checkout, branch, check } = value;
  if (!isAbsolute(checkout) || branch.startsWith("-") || branch.startsWith("refs/") || branch === "HEAD") throw new Error("chief_change needs an absolute checkout and a local branch name");
  const { root, common } = checkoutOf(checkout);
  const git = (...args: string[]) => execFileSync("git", ["--no-replace-objects", ...args], { cwd: root, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();
  const ref = `refs/heads/${branch}`;
  git("check-ref-format", ref);
  const base = git("show-ref", "--verify", "--hash", ref);
  if (realpathSync(checkout) !== root || realpathSync(git("rev-parse", "--show-toplevel")) !== root ||
      git("for-each-ref", "--format=%(symref)", ref) || git("cat-file", "-t", `${base}:packages/spur/src`) !== "tree" ||
      JSON.parse(git("show", `${base}:packages/spur/package.json`)).name !== "@tack/spur")
    throw new Error("chief_change needs the root of a Tack checkout and a direct local branch");
  const key = createHash("sha256").update(JSON.stringify([common, branch])).digest("hex");
  return { checkout: root, common, key, ref, branch, check };
}

type Target = ReturnType<typeof chiefTarget>;
/** What was begun is ended, also when the run is cancelled. */
const cleanup = new AbortController().signal;
/** Never through a replacement object, which could make an unrelated commit look like a descendant. */
const git = (cwd: string, signal: AbortSignal, ...args: string[]) => command("git", ["--no-replace-objects", ...args], { cwd, signal });

/** Kept in a ref of the checkout: who holds the branch, and the receipt of what was landed. A dead process holds nothing. */
interface Owner {
  host: string;
  home: string;
  /** 0: given up. */
  pid: number;
  /** When that process began, where the machine tells (Linux): a pid is used again. */
  birth?: string;
  token: string;
  last?: string;
  landed?: string;
  trial?: string;
}

function birth(pid: number): string | undefined {
  try {
    const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
    return stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19];
  } catch {
    return undefined;
  }
}

function alive({ host, pid, birth: began }: Owner): boolean {
  if (!pid) return false;
  if (host !== hostname()) return true;
  try {
    process.kill(pid, 0);
  } catch (error) {
    return (error as NodeJS.ErrnoException).code !== "ESRCH";
  }
  const now = birth(pid);
  return !now || !began || now === began;
}

export async function claim(target: Target, home: string, signal: AbortSignal) {
  const { checkout: cwd, key, ref } = target;
  const lock = `refs/tack/chief/${key}`;
  let oid = (await git(cwd, signal, "for-each-ref", "--format=%(objectname)", lock)).trim();
  const stored: Owner | undefined = oid ? JSON.parse(await git(cwd, signal, "cat-file", "blob", oid)) : undefined;
  if (stored && (alive(stored) || (stored.home !== home && (stored.pid || stored.landed)))) throw new Error("chief branch belongs to another running process or journal directory");
  const previous = stored?.home === home ? stored : undefined;
  let owner: Owner = { ...previous, host: hostname(), home, pid: process.pid, birth: birth(process.pid), token: randomUUID() };
  // Cancelled before the transaction, nothing happens; once it has begun, its result is waited for.
  async function update(next: Owner, landing?: { base: string; sha: string; branch: string; ready(): void }) {
    const hash = (await command("git", ["hash-object", "-w", "--stdin"], { cwd, input: JSON.stringify(next), signal: cleanup })).trim();
    const input = [oid ? `update ${lock} ${hash} ${oid}` : `create ${lock} ${hash}`];
    if (landing) {
      await available(target, landing.base, signal);
      landing.ready();
      signal.throwIfAborted();
      input.push(`verify refs/heads/${landing.branch} ${landing.sha}`, `update ${ref} ${landing.sha} ${landing.base}`);
    }
    await command("git", ["update-ref", "--no-deref", "--stdin"], { cwd, input: input.join("\n") + "\n", signal: cleanup });
    oid = hash;
    owner = next;
  }
  await update(owner);
  return {
    previous,
    land: (trial: string, base: string, sha: string, branch: string, ready: () => void) => update({ ...owner, trial, landed: sha }, { base, sha, branch, ready }),
    /** Names the journal that has the outcome, while no other process can own the branch. */
    resolve: (last: string) => update({ ...owner, last, landed: undefined, trial: undefined }),
    release: (last = owner.last) => update({ ...owner, pid: 0, last }),
  };
}

async function available({ checkout, ref, branch, common }: Target, base: string, signal: AbortSignal) {
  const [head, list, symbolic, dir] = await Promise.all([
    repository(checkout).head(branch),
    git(checkout, signal, "worktree", "list", "--porcelain", "-z"),
    git(checkout, signal, "for-each-ref", "--format=%(symref)", ref),
    git(checkout, signal, "rev-parse", "--path-format=absolute", "--git-common-dir"),
  ]);
  if (head !== base || symbolic.trim() || realpathSync(dir.trim()) !== common) throw new Error("chief target moved");
  if (list.split("\0").includes(`branch ${ref}`)) throw new Error("chief target is checked out");
}

/** The loaded build and the target have the change (`required`) and the same Spur; later commits elsewhere need not be built. */
export async function matches(target: Target, base: string, revision: string | null, signal: AbortSignal, required?: string) {
  if (!revision) return false;
  const { checkout } = target;
  if (required) for (const rev of [revision, base]) await git(checkout, signal, "merge-base", "--is-ancestor", required, rev);
  const trees = await git(checkout, signal, "rev-parse", ...[base, revision, required ?? base].map((rev) => `${rev}:packages/spur`));
  return new Set(trees.trim().split("\n")).size === 1;
}

/** The worktree the commit is made in. */
interface Candidate {
  cwd: string;
  branch: string;
  /** Throws unless `sha` is all there is on the branch: one clean child of the target within Spur's own files, or the exact inverse of what `undo` was given. */
  verify(sha: string): Promise<void>;
  check(): Promise<{ ok: boolean; output: string }>;
  undo(sha: string): Promise<string>;
}

export async function withCandidate(target: Target, base: string, signal: AbortSignal, work: (tree: Candidate) => Promise<void>) {
  const { checkout, check } = target;
  await available(target, base, signal);
  const repo = repository(checkout);
  const problem = await repo.preflight(target.branch, false);
  if (problem) throw new Error(problem);
  const id = randomUUID();
  const branch = `tack-chief/${id}`;
  const scratch = projectDir(checkout, "tmp");
  if (realpathSync(scratch) !== scratch) throw new Error("refusing a linked scratch directory");
  const cwd = join(scratch, `chief-${id}`);
  const at = (...args: string[]) => git(cwd, signal, ...args);
  const diff = (from: string, to: string) => at("diff", "--raw", "--no-abbrev", "--no-renames", "-z", from, to, "--");
  let inverse: string | undefined;
  async function verify(sha: string) {
    if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(sha)) throw new Error("missing full commit id");
    const [head, name, parents, dirty, changes, identity, author] = await Promise.all([
      at("rev-parse", "HEAD"), at("symbolic-ref", "HEAD"), at("show", "-s", "--format=%P", sha),
      at("status", "--porcelain", "--untracked-files=all"), diff(base, sha),
      at("var", "GIT_COMMITTER_IDENT"), at("show", "-s", "--format=%an <%ae>%n%cn <%ce>", sha),
    ]);
    const who = identity.replace(/ \d+ [+-]\d+\s*$/, "");
    if (head.trim() !== sha || name.trim() !== `refs/heads/${branch}` || parents.trim() !== base || dirty || author.trim() !== `${who}\n${who}`)
      throw new Error("expected one clean child commit under the configured identity");
    if (inverse !== undefined) {
      if (!inverse || inverse !== changes) throw new Error("the revert is not the exact inverse");
    } else {
      // Pairs of ":<old mode> <new mode> <old id> <new id> <status>" and the path.
      const entries = [...changes.matchAll(/([^\0]+)\0([^\0]+)\0/g)].map(([, modes, path]) => ({ modes: modes!, path: path! }));
      if (entries.some(({ modes }) => !/^:(?:000000|100644) 100644 /.test(modes))) throw new Error("only ordinary files may be added or edited");
      const [source, test] = [/^packages\/spur\/src\/[\w./-]+\.ts$/, /^tests\/unit\/spur[\w.-]*\.test\.ts$/];
      const outside = entries.find(({ path }) => !source.test(path) && !test.test(path) && path !== "docs/guide/spur.md");
      if (outside !== undefined) throw new Error(`outside Spur: ${outside.path}`);
      if (![source, test].every((one) => entries.some(({ path }) => one.test(path)))) throw new Error("a Spur change and regression test are required");
    }
    await available(target, base, signal);
  }
  try {
    signal.throwIfAborted();
    await git(checkout, cleanup, "worktree", "add", "-b", branch, cwd, base);
    await work({
      cwd, branch, verify,
      check: () => trunk(checkout, { check, suites: [] }, { target: base, prefix: "" }, signal).check(cwd),
      async undo(sha) {
        if (!(await repo.contains(base, sha))) throw new Error("the target no longer contains the chief commit");
        inverse = await diff(sha, `${sha}^`);
        // git revert commits without the pre-commit hook: the commit is made like every other.
        await at("revert", "--no-commit", sha);
        await at("commit", "-m", `revert(spur): withdraw chief change ${sha}`);
        return (await at("rev-parse", "HEAD")).trim();
      },
    });
  } finally {
    const tip = await repo.head(branch);
    if (tip && (await git(cwd, cleanup, "symbolic-ref", "HEAD").catch(() => "")).trim() === `refs/heads/${branch}`) {
      await git(checkout, cleanup, "worktree", "remove", "--force", cwd);
      await git(checkout, cleanup, "update-ref", "--no-deref", "-d", `refs/heads/${branch}`, tip);
    }
  }
}
