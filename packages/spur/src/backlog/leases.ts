/**
 * Who has what, for runs on different machines: one git ref per name in a
 * repository all of them can push to. A push that says which commit it expects
 * the ref at is taken or refused, so of several runs exactly one gets a name.
 * (Issues, labels and assignees have no such write: there the last one wins
 * and nobody is told.)
 *
 * The refs are under refs/autodev/: no branches, and nothing is built for them.
 * Each points to an empty commit whose message is the lease.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { command } from "../core/process.js";
import type { Written } from "./leased.js";

export interface Lease {
  by: string;
  /** Until when nobody else may take it, in ms; 0: nobody has it. */
  until: number;
  /** What became of the item, and since when: ahead of the card (./leased.ts), which is written afterwards. */
  column?: Written;
  at?: number;
  /** The card says the same: from here on it counts, since a person may move it. */
  shown?: boolean;
  /** The commit that brought the item in. */
  commit?: string | undefined;
}

export type Git = (args: string[], input?: string) => Promise<string>;

/** Shared with WiSE's AutoDev, as the marks on the boards are. */
const ROOT = "refs/autodev/";
/** The project's shared branch, as last fetched. */
const SHARED = "refs/shared";
const FETCH = ["fetch", "-q", "--no-tags", "--no-write-fetch-head"];
const TRIES = 8;
/** Refs in one push. */
const BATCH = 400;
/** What is asked for within this time goes in one push. */
const GATHER_MS = 25;

interface Change {
  name: string;
  lease: Lease;
  expected: string | undefined;
  won?: boolean;
}

/** Runs `work`; who asks while it runs shares one more run after it, since the one under way may have missed what just changed. */
export function latest(work: () => Promise<void>): () => Promise<void> {
  let running = Promise.resolve();
  let next: Promise<void> | undefined;
  return () =>
    (next ??= running
      .catch(() => undefined)
      .then(() => {
        next = undefined;
        return (running = work());
      }));
}

export class Leases {
  private known = new Map<string, { oid: string; lease: Lease }>();
  private queue: Change[] = [];
  /** Why the last push was refused. */
  private refused: unknown;
  private readonly push = latest(() => this.send());
  /** Reads them all; to be called once before anything else. */
  readonly refresh = latest(() => this.read());

  /** `git` runs in `dir`, a bare repository of its own: the project's checkout sees nothing of this. The commits in `objects`, the project's, need not be fetched again. */
  constructor(
    private readonly dir: string,
    private readonly git: Git,
    private readonly url: string,
    private readonly objects: string,
  ) {}

  get(name: string): Lease | undefined {
    return this.known.get(name)?.lease;
  }

  /**
   * Puts what `next` makes of a lease in its place, if nobody else changed it meanwhile; else `next` is asked again with the new one.
   * false when `next` wants no change.
   */
  async move(name: string, next: (lease: Lease | undefined) => Lease | undefined | Promise<Lease | undefined>): Promise<boolean> {
    for (let i = 0; i < TRIES; i++) {
      const now = this.known.get(name);
      const lease = await next(now?.lease);
      if (lease !== undefined) {
        const change: Change = { name, lease, expected: now?.oid };
        this.queue.push(change);
        do await this.push();
        while (this.queue.includes(change));
        if (change.won) return true;
      } else if (i > 0) return false;
      // What was read earlier may be out of date.
      else await this.refresh();
    }
    throw new Error(`${name}: not written in ${TRIES} tries: ${String(this.refused)}`);
  }

  /** Which of these commits the shared branch has, as far as it can be read now. */
  async reached(branch: string, commits: readonly string[]): Promise<string[]> {
    if (commits.length === 0) return [];
    // Nobody may have pushed that branch yet, or it is not to be had now: the next look will tell.
    await this.git([...FETCH, this.url, `+refs/heads/${branch}:${SHARED}`]).catch(() => undefined);
    const has = await Promise.all(commits.map((commit) => this.git(["merge-base", "--is-ancestor", commit, SHARED]).then(() => true, () => false)));
    return commits.filter((_, i) => has[i]);
  }

  /** Many at once go in one push, in which each ref is still taken or refused by itself. When it fails for good nothing stays queued: who asked is told, or asks again. */
  private async send(): Promise<void> {
    await sleep(GATHER_MS);
    const first = new Map<string, Change>();
    for (const change of this.queue) if (first.size < BATCH && !first.has(change.name)) first.set(change.name, change);
    const later = this.queue.filter((change) => first.get(change.name) !== change);
    this.queue = [];
    const batch = [...first.values()];
    if (batch.length === 0) return;
    const tree = (await this.git(["hash-object", "-t", "tree", "-w", "--stdin"], "")).trim();
    const oids: string[] = [];
    // Each is a process of its own: a few at a time.
    while (oids.length < batch.length) oids.push(...(await Promise.all(batch.slice(oids.length, oids.length + 16).map(async ({ lease }) => (await this.git(["commit-tree", tree], JSON.stringify(lease))).trim()))));
    try {
      await this.git(["push", "-q", ...batch.map(({ name, expected = "" }) => `--force-with-lease=${ROOT}${name}:${expected}`), this.url, ...batch.map(({ name }, i) => `${oids[i]}:${ROOT}${name}`)]);
      batch.forEach(({ name, lease }, i) => this.known.set(name, { oid: oids[i]!, lease }));
    } catch (error) {
      // Some were refused, or the answer was lost: where the refs are now says which.
      this.refused = error;
      await this.refresh();
    }
    batch.forEach((change, i) => (change.won = this.known.get(change.name)?.oid === oids[i]));
    this.queue.unshift(...later);
  }

  private async read(): Promise<void> {
    if (!existsSync(this.dir)) {
      await mkdir(this.dir, { recursive: true });
      await this.git(["init", "-q", "--bare"]);
      await writeFile(join(this.dir, "objects", "info", "alternates"), `${this.objects}\n`);
    }
    await this.git([...FETCH, "--prune", this.url, `+${ROOT}*:${ROOT}*`]);
    const refs = await this.git(["for-each-ref", '--format={"name":"%(refname:lstrip=2)","oid":"%(objectname)","lease":%(contents:subject)}', ROOT]);
    const all = JSON.parse(`[${refs.trim().replaceAll("\n", ",")}]`) as { name: string; oid: string; lease: Lease }[];
    this.known = new Map(all.map(({ name, ...rest }) => [name, rest]));
  }
}

/** For `gh`: the login of the person who runs this, also where the harness was given a home of its own. */
export function ghEnv(): NodeJS.ProcessEnv {
  const theirs = join(userInfo().homedir, ".config", "gh");
  const { GH_CONFIG_DIR: set, GH_TOKEN: token } = process.env;
  return { ...process.env, ...(set === undefined && token === undefined && existsSync(join(theirs, "hosts.yml")) && { GH_CONFIG_DIR: theirs }) };
}

/** Git in the directory of the leases. What it commits bears the name git is configured with in `project`, as every commit of a run does; where none is, git refuses. */
export function gitIn(dir: string, url: string, signal: AbortSignal, project: string): Git {
  const env = { ...ghEnv(), GIT_TERMINAL_PROMPT: "0" };
  // `dir` has no name to commit under, so commits are made in the project, by the guarded git of @tack/devkit; the rest needs no guard.
  const git = process.env.TACK_GIT ?? "git";
  // A connection that says nothing any more is given up soon.
  const settings = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=15"];
  // For GitHub the login of `gh` is enough; elsewhere git's own is used.
  if (url.startsWith("https://github.com/")) settings.push("-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential");
  return (args, input) =>
    args[0] === "commit-tree"
      ? command("git", ["-c", "user.useConfigOnly=true", ...args], { cwd: project, signal, env: { ...env, GIT_OBJECT_DIRECTORY: join(dir, "objects") }, input })
      : command(git, [...settings, ...args], { cwd: dir, signal, env, input });
}

/** Runs one piece of work after another; two begin at least `pauseMs` apart. */
export function paced(pauseMs: number): <T>(work: () => Promise<T>) => Promise<T> {
  let turn: Promise<unknown> = Promise.resolve();
  return (work) => {
    const mine = turn.then(work);
    turn = Promise.allSettled([mine, turn.then(() => sleep(pauseMs))]);
    return mine;
  };
}
