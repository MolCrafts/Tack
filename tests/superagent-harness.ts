/** The real Superagent engine over the fakes (kept apart from them: the browser checks load the fakes in plain Node, which cannot load the engine). */
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../packages/superagent/src/config.ts";
import { Engine } from "../packages/superagent/src/core/engine.ts";
import { FileStore, type Store } from "../packages/superagent/src/core/store.ts";
import { Workspaces } from "../packages/superagent/src/workspace/workspaces.ts";
import type { Trigger } from "../packages/superagent/src/core/model.ts";
import { FakeDriver, FakeTracker, git, result, upstream, type Script } from "./superagent-fakes.ts";

export const REPO = "acme/demo";

/** The real engine over the fakes, with a clock the test moves. */
export function superagent(script: Script, opts: { files?: Record<string, string>; config?: Record<string, unknown>; store?: Store; stateDir?: string; tracker?: FakeTracker; claude?: Script } = {}) {
  const remote = opts.tracker?.remote ?? upstream(opts.files);
  const tracker = opts.tracker ?? new FakeTracker(remote);
  if (opts.tracker === undefined) tracker.addIssue(REPO, 1, { title: "Add hello file" });
  const stateDir = opts.stateDir ?? mkdtempSync(join(tmpdir(), "superagent-state-"));
  const path = join(stateDir, "state.json");
  const store = opts.store ?? new FileStore(path);
  const clock = { t: 1_000_000_000 };
  const codex = new FakeDriver(script, "codex");
  const claude = new FakeDriver(opts.claude ?? script, "claude");
  const logs: string[] = [];
  const engine = new Engine({
    config: parseConfig({ stateDir, repos: [REPO], pollIntervalMs: 0, reconcileMs: 3_600_000, maxAttempts: 2, ...opts.config }),
    store, tracker, workspaces: new Workspaces(stateDir, tracker), drivers: { codex, claude }, now: () => clock.t,
    log: (level, message) => void logs.push(`${level}: ${message}`),
  });
  const settle = async (passes = 4): Promise<void> => {
    for (let i = 0; i < passes; i++) {
      await engine.tick();
      await engine.idle();
    }
  };
  /** Pretend the pull request of issue 1's fix is there to be reviewed. */
  const openPull = (number = 100): string => {
    const fix = engine.task(`${REPO}#1`)!;
    tracker.addIssue(REPO, number, { isPr: true, title: "Add hello", author: "tack[bot]", headRef: fix.branch!, headSha: fix.pushedSha!, baseRef: "main" });
    git(remote, "update-ref", `refs/pull/${number}/head`, fix.pushedSha!);
    return fix.pushedSha!;
  };
  return { remote, tracker, engine, codex, claude, store, stateDir, path, clock, settle, logs, openPull, checkout: (number: number) => join(stateDir, "work", "acme__demo", String(number)) };
}

/** The worker's side of a fix and its review: writes hello.txt, and finds nothing (or what `changes` says) in a review. */
export const worksAndReviews = (changes = false): Script => ({ cwd, text }) => {
  if (text.includes("reviewing a pull request")) return { status: "completed", answer: `Read it.\n<tack-result>${JSON.stringify({ status: "ready", summary: "Clean", changes })}</tack-result>` };
  writeFileSync(join(cwd, "hello.txt"), "hello\n");
  return { status: "completed", answer: result("ready", "Added hello.txt") };
};

export const pushed = (number: number, sha: string): Trigger => ({ id: `pushed:${number}:${sha}`, source: "poll", kind: "pushed", repo: REPO, number, isPr: true, actor: "frank", sha, receivedAt: 0 });
