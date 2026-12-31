/** The bot's real engine over the fakes, with a clock the test moves (kept apart from them: the browser checks load the fakes in plain Node, which cannot load the engine). */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type BotConfig, parseConfig } from "../packages/rein/src/config.ts";
import { Engine } from "../packages/rein/src/core/engine.ts";
import type { Trigger } from "../packages/rein/src/core/model.ts";
import { FileStore, type Store } from "../packages/rein/src/core/store.ts";
import { LabRecorder, repoHome } from "../packages/rein/src/lab.ts";
import type { ReadSpec } from "../packages/rein/src/reading.ts";
import { Workspaces } from "../packages/rein/src/workspace/workspaces.ts";
import { FakeTracker, git, upstream, type Script } from "./rein-fakes.ts";

export const REPO = "acme/demo";
export const KEY = `${REPO}#1`;

export const botConfig = (stateDir: string, bot: Record<string, unknown> = {}): BotConfig => parseConfig({ bot: { enabled: true, ...bot } }, stateDir).bot!;

export function rein(script: Script, opts: { config?: Record<string, unknown>; store?: Store; stateDir?: string; tracker?: FakeTracker; root?: string } = {}) {
  const tracker = opts.tracker ?? new FakeTracker(upstream());
  if (opts.tracker === undefined) for (const number of [1, 2, 3]) tracker.addIssue(REPO, number);
  const { remote } = tracker;
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "rein-state-"));
  const path = join(stateDir, "state.json");
  const store = opts.store ?? new FileStore(path);
  const clock = { t: 1000 * 24 * 3600_000 };
  const asked: ReadSpec[] = [];
  const logs: string[] = [];
  const { root } = opts;
  const engine = new Engine({
    config: botConfig(stateDir, { repos: [REPO], pollIntervalMs: 0, reconcileMs: 3_600_000, maxAttempts: 2, ...opts.config }),
    store,
    tracker,
    workspaces: new Workspaces(root === undefined ? stateDir : (repo) => repoHome(root, repo), tracker),
    read: async (_task, spec) => (asked.push(spec), script(spec)),
    ...(root !== undefined && { recorder: new LabRecorder(() => root) }),
    now: () => clock.t,
    log: (level, message) => void logs.push(`${level}: ${message}`),
  });
  /** One pass plus whatever attempt it started, a few times: the last ones are for the outbox. */
  const settle = async (passes = 4): Promise<void> => {
    for (let i = 0; i < passes; i++) {
      await engine.tick();
      await engine.idle();
    }
  };
  /** A pull request's (new) head, which lives only at refs/pull/<n>/head, as a fork's does. */
  const pull = (number: number, text = "new feature\n"): string => {
    const fork = mkdtempSync(join(tmpdir(), "rein-fork-"));
    git(fork, "clone", "-q", remote, ".");
    writeFileSync(join(fork, "feature.txt"), text);
    git(fork, "add", "-A");
    git(fork, "commit", "-q", "-m", "feature");
    git(fork, "push", "-q", "origin", `+HEAD:refs/pull/${number}/head`);
    const headSha = git(fork, "rev-parse", "HEAD");
    tracker.addIssue(REPO, number, { isPr: true, title: "Add a feature", headSha, baseRef: "main" });
    return headSha;
  };
  return { remote, tracker, engine, asked, store, stateDir, path, clock, settle, logs, pull, checkout: (number: number) => join(stateDir, "work", "acme__demo", String(number)) };
}

export const pushed = (number: number, sha: string): Trigger => ({ id: `pushed:${number}:${sha}`, source: "poll", kind: "pushed", repo: REPO, number, isPr: true, actor: "frank", sha, receivedAt: 0 });
export const opened: Trigger = { id: "opened:1", source: "poll", kind: "opened", repo: REPO, number: 1, isPr: false, actor: "stranger", receivedAt: 0 };
