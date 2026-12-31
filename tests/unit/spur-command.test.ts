/**
 * `tack spur` against a stand-in `tack web`: every run is posted to the
 * Workflows API (which opens its session), the login is reused or obtained
 * by starting `tack web`, and --follow prints progress until the run ends.
 */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { progressLines, run } from "../../packages/spur/src/command.ts";
import type { RunView } from "../../packages/spur/src/runs.ts";

function web(runs: RunView[] = []) {
  const posts: Record<string, unknown>[] = [];
  let polls = 0;
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.searchParams.has("token")) return new Response(null, { status: 302, headers: { "set-cookie": "owner=yes; Path=/; HttpOnly" } });
    if ((init?.headers as Record<string, string> | undefined)?.cookie !== "owner=yes") return Response.json({ error: "login" }, { status: 401 });
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ runId: "run-1", jobId: "job-1", provider: "codex", sessionId: "session-9" });
    }
    if (url.searchParams.has("run")) return Response.json({ run: runs[Math.min(polls++, runs.length - 1)] });
    return Response.json({ runs: [] });
  }) as typeof globalThis.fetch;
  return { fetch, posts };
}

function context() {
  const home = mkdtempSync(join(tmpdir(), "tack-workflow-cmd-"));
  const out: string[] = [], err: string[] = [];
  return { ctx: { home, out: (text: string) => out.push(text), err: (text: string) => err.push(text) }, out, err, home };
}

const base: RunView = { id: "run-1", name: "spur", description: "", phases: [], saved: { provider: "codex", sessionId: "session-9", cwd: "/w" }, status: "running", agents: [], lines: [], startedAt: "2026-12-12T20:00:00.000Z" };

describe("tack spur", () => {
  it("starts tack web when no login answers, then posts the run with its workspace, title and args", async () => {
    const { fetch, posts } = web();
    const t = context();
    const started: string[] = [];
    writeFileSync(join(t.home, "args.json"), JSON.stringify({ target: "x" }));
    const code = await run(["run", "--args-file", "args.json", "--title", "QE"], t.ctx, {
      fetch, env: {}, cwd: t.home, sleep: async () => {},
      startWeb: async (_home, cwd) => { started.push(cwd); return "http://127.0.0.1:3080/?token=abc"; },
    });
    expect(code).toBe(0);
    expect(started).toEqual([t.home]);
    expect(posts).toEqual([{ action: "run", workspace: t.home, title: "QE", args: { target: "x" } }]);
    expect(t.out.join("")).toContain("started spur: run run-1 in session session-9");
    expect(JSON.parse(readFileSync(join(t.home, "agent-auth.json"), "utf8"))).toEqual({ default: "http://127.0.0.1:3080", origins: { "http://127.0.0.1:3080": { cookie: "owner=yes" } } });
  });

  it("reuses a login that answers, joins --session, and refuses --no-start without one", async () => {
    const { fetch, posts } = web();
    const t = context();
    writeFileSync(join(t.home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
    const deps = { fetch, env: {}, cwd: t.home, sleep: async () => {}, startWeb: async () => { throw new Error("must not start"); } };
    expect(await run(["run", "--session", "session-2", "--args", "{\"a\":1}"], t.ctx, deps)).toBe(0);
    expect(posts).toEqual([{ action: "run", session: "session-2", args: { a: 1 } }]);
    // The number the user names is the run's `agents`; unsaid, the loop's default applies.
    expect(await run(["run", "--session", "session-2", "--agents", "120", "--args", "{\"a\":1}"], t.ctx, deps)).toBe(0);
    expect(posts[1]).toEqual({ action: "run", session: "session-2", args: { a: 1, agents: 120 } });
    expect(await run(["run", "--session", "session-2", "--gpus", "4", "--args", "{\"compute\":{\"gpus\":1}}"], t.ctx, deps)).toBe(0);
    expect(posts[2]).toEqual({ action: "run", session: "session-2", args: { compute: { gpus: 1, gpu_budget: 4 } } });
    expect(await run(["run", "--session", "session-2", "--gpus", "all"], t.ctx, deps)).toBe(1);
    expect(await run(["run", "--session", "session-2", "--agents", "many"], t.ctx, deps)).toBe(1);
    const fresh = context();
    expect(await run(["run", "--no-start"], fresh.ctx, deps)).toBe(1);
    expect(fresh.err.join("")).toContain("no `tack web` answers");
    expect(await run(["run", "--args", "[1]"], t.ctx, deps)).toBe(1);
  });

  it("carries a run on, with another number of agents when one is named", async () => {
    const { fetch, posts } = web();
    const t = context();
    writeFileSync(join(t.home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
    const deps = { fetch, env: {}, cwd: t.home, sleep: async () => {}, startWeb: async () => "" };
    expect(await run(["resume", "old-1"], t.ctx, deps)).toBe(0);
    expect(await run(["resume", "old-1", "--agents", "40"], t.ctx, deps)).toBe(0);
    expect(posts).toEqual([{ action: "resume", run: "old-1" }, { action: "resume", run: "old-1", agents: 40 }]);
    expect(t.out.join("")).toContain("carrying on as run run-1 in session session-9");
    expect(await run(["resume", "old-1", "--gpus", "2", "--provider", "claude-code"], t.ctx, deps)).toBe(0);
    expect(posts[2]).toEqual({ action: "resume", run: "old-1", gpu_budget: 2, provider: "claude-code" });
    expect(await run(["resume"], t.ctx, deps)).toBe(1);
    expect(await run(["resume", "old-1", "--agents", "0"], t.ctx, deps)).toBe(1);
  });

  it("refuses an option that the command would not read", async () => {
    const { fetch, posts } = web();
    const t = context();
    writeFileSync(join(t.home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
    const deps = { fetch, env: {}, cwd: t.home, sleep: async () => {}, startWeb: async () => "" };
    for (const argv of [["resume", "old-1", "--title", "x"], ["cancel", "old-1", "--agents", "3"], ["status", "old-1", "--gpus", "2"], ["add", "old-1", "--args", "{\"items\":[]}", "--provider", "codex"]]) expect(await run(argv, t.ctx, deps)).toBe(1);
    expect(t.err).toEqual(["resume does not take --title", "cancel does not take --agents", "status does not take --gpus", "add does not take --provider"].map((line) => `tack spur: ${line}\n`));
    expect(posts).toEqual([]);
  });

  it("follows a run until it ends and exits by its status", async () => {
    const t = context();
    writeFileSync(join(t.home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
    const agent = { seq: 1, label: "census-w1", phase: "Census", childId: "c", outcome: "running" as const, startedAt: "2026-12-12T20:00:01.000Z" };
    const { fetch } = web([
      { ...base, lines: [{ at: "2026-12-12T20:00:00.500Z", kind: "phase", text: "Census" }], agents: [agent] },
      { ...base, status: "completed", value: { status: "done" }, lines: [{ at: "2026-12-12T20:00:00.500Z", kind: "phase", text: "Census" }], agents: [{ ...agent, outcome: "completed", endedAt: "2026-12-12T20:05:00.000Z" }] },
    ]);
    expect(await run(["status", "run-1", "--follow"], t.ctx, { fetch, env: {}, cwd: t.home, sleep: async () => {}, startWeb: async () => "" })).toBe(0);
    const text = t.out.join("");
    expect(text.match(/agent #1 census-w1 \[Census\] started/gu)).toHaveLength(1);
    expect(text).toContain("20:05:00  agent #1 census-w1 [Census] completed");
    expect(text).toContain('"status": "done"');
  });

  it("prints each change once, oldest first", () => {
    const seen = new Set<string>();
    const run1 = { ...base, lines: [{ at: "2026-12-12T20:00:02.000Z", kind: "log" as const, text: "b" }, { at: "2026-12-12T20:00:01.000Z", kind: "phase" as const, text: "A" }] };
    expect(progressLines(run1, seen)).toEqual(["20:00:01  phase A", "20:00:02  b"]);
    expect(progressLines(run1, seen)).toEqual([]);
  });

  it("sends stop policies, pause/unpause, and resume --more-waves over the API", async () => {
    const { fetch, posts } = web();
    const t = context();
    writeFileSync(join(t.home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
    const deps = { fetch, env: {}, cwd: t.home, sleep: async () => {}, startWeb: async () => "" };
    expect(await run(["pause", "r1", "--immediate"], t.ctx, deps)).toBe(0);
    expect(await run(["unpause", "r1"], t.ctx, deps)).toBe(0);
    expect(await run(["stop", "r1", "--after-items"], t.ctx, deps)).toBe(0);
    expect(await run(["cancel", "r1", "--after-queue"], t.ctx, deps)).toBe(0);
    expect(await run(["resume", "r1", "--more-waves", "4"], t.ctx, deps)).toBe(0);
    expect(posts).toEqual([
      { action: "pause", run: "r1", mode: "immediate" },
      { action: "unpause", run: "r1" },
      { action: "stop", run: "r1", policy: "after_items" },
      { action: "stop", run: "r1", policy: "after_queue" },
      { action: "resume", run: "r1", more_waves: 4 },
    ]);
  });
});
