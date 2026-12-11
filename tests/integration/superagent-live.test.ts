/**
 * Live smoke (opt-in, spends tokens): the whole engine against a local bare
 * "GitHub", driving the real Codex app-server and Claude Code.
 *   SUPERAGENT_LIVE=1 npx rstest run tests/integration/superagent-live.test.ts
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { Engine } from "../../packages/superagent/src/core/engine.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { Workspaces } from "../../packages/superagent/src/workspace/workspaces.ts";
import { CodexDriver } from "../../packages/superagent/src/worker/codex.ts";
import { ClaudeDriver } from "../../packages/superagent/src/worker/claude.ts";
import { FakeTracker, git, mention, upstream } from "../superagent-fakes.ts";

const live = process.env.SUPERAGENT_LIVE === "1" ? describe : describe.skip;

live.each(["codex", "claude"] as const)("live %s worker", (driver) => {
  it("turns an issue into a pushed, verified commit", { timeout: 600_000 }, async () => {
    const remote = upstream({ "greet.py": "def greet(name):\n    return 'hi ' + name\n" });
    const tracker = new FakeTracker(remote);
    tracker.addIssue("acme/demo", 7, { title: "greet should say hello", body: "greet('Ann') returns 'hi Ann'. It should return 'hello Ann'. Add test_greet.py (plain asserts, runnable with `python3 test_greet.py`) and make it pass." });
    const stateDir = mkdtempSync(join(tmpdir(), `superagent-live-${driver}-`));
    const config = parseConfig({ stateDir, repos: ["acme/demo"], pollIntervalMs: 0, reconcileMs: 3_600_000, defaultDriver: driver, maxTurns: 4, codexSandbox: "danger-full-access" });
    const engine = new Engine({ config, store: new FileStore(join(stateDir, "state.json")), tracker, workspaces: new Workspaces(stateDir, tracker), drivers: { codex: new CodexDriver(config.codexCommand), claude: new ClaudeDriver({ command: config.claudeCommand }) }, log: (l, m) => console.log(`[${l}] ${m}`) });
    await engine.intake([mention("acme/demo", 7, 1, "@tack please fix this")]);
    for (let i = 0; i < 4; i++) {
      await engine.tick();
      await engine.idle();
    }
    const task = engine.task("acme/demo#7")!;
    console.log(JSON.stringify({ stage: task.stage, waitingOn: task.waitingOn, summary: task.summary, error: task.lastError, session: task.session, history: task.history }, null, 2));
    expect(task.stage).toBe("waiting");
    expect(task.waitingOn).toBe("ci");
    const branch = task.branch!;
    expect(git(remote, "show", `${branch}:greet.py`)).toContain("hello");
    expect(git(remote, "ls-tree", "--name-only", branch)).toContain("test_greet.py");
    expect(tracker.calls.map((c) => c.kind)).toEqual(["react", "pr", "comment"]);
    console.log(tracker.comments()[0]);
  });
});
