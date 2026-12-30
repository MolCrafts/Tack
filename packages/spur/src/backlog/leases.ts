/**
 * Who has what, for runs on different machines: one git ref per name in a
 * repository all of them can push to. A push that says which commit it expects
 * the ref at is taken or refused, so of several runs exactly one gets a name. (Issues, labels and assignees have no such write: there the
 * last one wins and nobody is told.)
 *
 * The refs are under refs/autodev/: no branches, and nothing is built for them.
 * Each points to an empty commit whose message is the lease.
 */
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { userInfo } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { command, readRemote } from "../core/process.js";

export interface Lease {
  by: string;
  /** Until when nobody else may take it, in ms; 0: nobody has it. */
  until: number;
  /** What became of it, and since when: ahead of the card (./leased.ts), which is written afterwards. */
  column?: string;
  at?: number;
  /** The card says the same: from here on it counts, since a person may move it. */
  shown?: boolean;
  /** The commit that brought the item in. */
  commit?: string;
}

export type Git = (args: string[], input?: string) => Promise<string>;

/** Shared with WiSE's AutoDev, as the marks on the boards are. */
const ROOT = "refs/autodev/";
const TRIES = 8;
/** Refs in one push. */
const BATCH = 400;
/** What is asked for within this time goes in one push. */
const GATHER_MS = 25;

interface Change {
  name: string;
  lease: Lease;
  expected: string | undefined;
  settle: { resolve(won: boolean): void; reject(error: unknown): void };
}

/** Runs `work`; who asks while it runs shares one more run after it, since the one under way may have missed what just changed. */
export function latest(work: () => Promise<void>): () => Promise<void> {
  let running: Promise<void> | undefined;
  let next: Promise<void> | undefined;
  const ask = (): Promise<void> => {
    if (running === undefined) return (running = work().finally(() => (running = undefined)));
    return (next ??= running
      .catch(() => undefined)
      .then(() => {
        next = undefined;
        return ask();
      }));
  };
  return ask;
}

export class Leases {
  private known: Map<string, { oid: string; lease: Lease }> | undefined;
  private tree: Promise<string> | undefined;
  private queue: Change[] = [];
  private pushing = false;
  /** Reads them all. */
  readonly refresh = latest(() => this.read());

  /** `git` runs in `dir`, a bare repository of its own: the project's checkout sees nothing of this. */
  constructor(
    private readonly dir: string,
    private readonly git: Git,
    private readonly url: string,
    /** Where the project's own commits are: they need not be fetched again. */
    private readonly objects?: string,
  ) {}

  get(name: string): Lease | undefined {
    return this.known?.get(name)?.lease;
  }

  /**
   * Puts what `next` makes of a lease in its place, if nobody else changed it meanwhile; else `next` is asked again with the new one.
   * false when `next` wants no change.
   */
  async move(name: string, next: (lease: Lease | undefined) => Lease | undefined | Promise<Lease | undefined>): Promise<boolean> {
    let fresh = this.known === undefined;
    if (fresh) await this.refresh();
    for (let i = 0; i < TRIES; i++) {
      const now = this.known!.get(name);
      const lease = await next(now?.lease);
      if (lease !== undefined) {
        // Lost: what is known is new by now.
        if (await this.push(name, lease, now?.oid)) return true;
      } else if (fresh) return false;
      // What was read earlier may be out of date.
      else await this.refresh();
      fresh = true;
    }
    throw new Error(`${name}: others kept changing it`);
  }

  /** Which of these commits the shared branch has, as far as it can be read now. */
  async reached(branch: string, commits: readonly string[]): Promise<Set<string>> {
    if (commits.length === 0) return new Set();
    const shared = "refs/shared";
    try {
      await this.git(["fetch", "-q", "--no-tags", "--no-write-fetch-head", this.url, `+refs/heads/${branch}:${shared}`]);
    } catch {
      // Nobody has pushed that branch yet, or it is not to be had now: the next look will tell.
      return new Set();
    }
    const has = async (commit: string) => /^[0-9a-f]{40}$/.test(commit) && (await this.git(["merge-base", "--is-ancestor", commit, shared]).then(() => true, () => false));
    const known = await Promise.all(commits.map(has));
    return new Set(commits.filter((_, i) => known[i]));
  }

  /** Many at once go in one push, in which each ref is still taken or refused by itself. */
  private push(name: string, lease: Lease, expected: string | undefined): Promise<boolean> {
    return new Promise((resolve, reject) => {
      this.queue.push({ name, lease, expected, settle: { resolve, reject } });
      if (!this.pushing) void this.pump();
    });
  }

  private async pump(): Promise<void> {
    this.pushing = true;
    while (this.queue.length > 0) {
      await sleep(GATHER_MS);
      const batch: Change[] = [];
      const later: Change[] = [];
      for (const change of this.queue) (batch.length < BATCH && !batch.some(({ name }) => name === change.name) ? batch : later).push(change);
      this.queue = later;
      await this.send(batch).catch((error: unknown) => batch.forEach(({ settle }) => settle.reject(error)));
    }
    this.pushing = false;
  }

  private async send(batch: Change[]): Promise<void> {
    this.tree ??= this.git(["hash-object", "-t", "tree", "-w", "--stdin"], "")
      .then((out) => out.trim())
      .catch((error: unknown) => {
        this.tree = undefined;
        throw error;
      });
    const tree = await this.tree;
    const oids: string[] = [];
    for (let i = 0; i < batch.length; i += 16) oids.push(...(await Promise.all(batch.slice(i, i + 16).map(async ({ lease }) => (await this.git(["commit-tree", tree], JSON.stringify(lease))).trim()))));
    try {
      await this.git(["push", "-q", ...batch.map(({ name, expected = "" }) => `--force-with-lease=${ROOT}${name}:${expected}`), this.url, ...batch.map(({ name }, i) => `${oids[i]}:${ROOT}${name}`)]);
      batch.forEach(({ name, lease, settle }, i) => {
        this.known!.set(name, { oid: oids[i]!, lease });
        settle.resolve(true);
      });
    } catch (error) {
      // Some were refused, or the answer was lost: where the refs are now says which.
      await this.refresh();
      const contended =
        /stale info|reference already exists|cannot lock ref|failed to lock/i.test(String(error)) ||
        batch.some(({ name, expected }, i) => {
          const now = this.known!.get(name)?.oid;
          return now === oids[i] || now !== expected;
        });
      batch.forEach(({ name, expected, settle }, i) => {
        const now = this.known!.get(name)?.oid;
        if (now === oids[i]) settle.resolve(true);
        else if (now !== expected || contended) settle.resolve(false);
        else settle.reject(error);
      });
    }
  }

  private async read(): Promise<void> {
    if (!existsSync(this.dir)) {
      await mkdir(this.dir, { recursive: true });
      await this.git(["init", "-q", "--bare"]);
      if (this.objects !== undefined) await writeFile(join(this.dir, "objects", "info", "alternates"), `${this.objects}\n`);
    }
    await this.git(["fetch", "-q", "--prune", "--no-tags", "--no-write-fetch-head", this.url, `+${ROOT}*:${ROOT}*`]);
    const known: typeof this.known = new Map();
    for (const line of (await this.git(["for-each-ref", "--format=%(objectname) %(refname) %(contents:subject)", ROOT])).split("\n")) {
      const [, oid, name, text] = /^(\S+) refs\/autodev\/(\S+) (.*)$/.exec(line) ?? [];
      if (oid === undefined) continue;
      known.set(name!, { oid, lease: leaseOf(text!) });
    }
    this.known = known;
  }
}

function leaseOf(text: string): Lease {
  try {
    const { by, until, column, at, shown, commit } = JSON.parse(text) as Lease;
    if (typeof by === "string" && typeof until === "number")
      return { by, until, ...(typeof column === "string" && { column }), ...(typeof at === "number" && { at }), ...(shown === true && { shown }), ...(typeof commit === "string" && { commit }) };
  } catch {
    // Written by hand or by something else: nobody has it.
  }
  return { by: "", until: 0 };
}

/** For `gh`: the login of the person who runs this, also where the harness was given a home of its own. */
export function ghEnv(): NodeJS.ProcessEnv {
  const theirs = join(userInfo().homedir, ".config", "gh");
  const { GH_CONFIG_DIR: set, GH_TOKEN: token } = process.env;
  return { ...process.env, ...(set === undefined && token === undefined && existsSync(join(theirs, "hosts.yml")) && { GH_CONFIG_DIR: theirs }) };
}

/** Git in the directory of the leases. What it commits bears the name git is configured with in `project`, as every commit of a run does. */
export function gitIn(dir: string, url: string, signal: AbortSignal, project = dir): Git {
  const env = { ...ghEnv(), GIT_TERMINAL_PROMPT: "0", LC_ALL: "C" };
  // For GitHub the login of `gh` is enough; elsewhere git's own is used.
  const login = url.startsWith("https://github.com/") ? ["-c", "credential.helper=", "-c", "credential.helper=!gh auth git-credential"] : [];
  // A connection that says nothing any more is given up soon. Every push names the commit it replaces, so it may be sent twice.
  const patience = ["-c", "http.lowSpeedLimit=1", "-c", "http.lowSpeedTime=15"];
  // The guard of @tack/devkit asks the directory for the name, and this one has none: the name comes from the project, below.
  const once: Git = (args, input) => command(process.env.TACK_GIT ?? "git", ["-C", dir, ...patience, ...login, ...args], { cwd: process.cwd(), signal, env: { ...env, ...who }, ...(input !== undefined && { input }) });
  let who: Record<string, string> | undefined;
  const named = async (): Promise<void> => {
    if (who !== undefined) return;
    const said = async (key: string) => (await command("git", ["-C", project, "config", key], { cwd: process.cwd(), signal, env }).catch(() => "")).trim();
    const [name, email] = await Promise.all([said("user.name"), said("user.email")]);
    if (name === "" || email === "") throw new Error(`spur: git knows no name to commit under in ${project}; a person sets it: git config user.name "…" && git config user.email "…"`);
    who = { GIT_AUTHOR_NAME: name, GIT_AUTHOR_EMAIL: email, GIT_COMMITTER_NAME: name, GIT_COMMITTER_EMAIL: email };
  };
  return async (args, input) => {
    if (args[0] === "commit-tree") await named();
    return args[0] === "fetch" || args[0] === "push" ? readRemote(() => once(args, input), signal) : once(args, input);
  };
}

/** Runs one piece of work after another; two begin at least `pauseMs` apart. */
export function paced(pauseMs: number): <T>(work: () => Promise<T>) => Promise<T> {
  let turn: Promise<unknown> = Promise.resolve();
  return (work) => {
    const gap = turn.then(() => sleep(pauseMs));
    const mine = turn.then(work);
    turn = Promise.all([gap, mine.catch(() => undefined)]);
    return mine;
  };
}
