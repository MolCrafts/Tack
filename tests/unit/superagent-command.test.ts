/**
 * `tack superagent` against a stand-in `tack web`: reads the deployment and
 * one task, and posts each control action to the owner API.
 */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { run } from "../../packages/superagent/src/command.ts";

function setup() {
  const home = mkdtempSync(join(tmpdir(), "tack-superagent-cmd-"));
  writeFileSync(join(home, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "owner=yes" } } }));
  const posts: unknown[] = [], gets: string[] = [], out: string[] = [], err: string[] = [];
  const task = { key: "o/r#7", title: "Fix it", stage: "running", driver: "codex", attempts: 1, prNumber: 9 };
  const fetch = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    if (url.pathname !== "/api/superagent") return Response.json({ error: "no" }, { status: 404 });
    if (init?.method === "POST") {
      posts.push(JSON.parse(String(init.body)));
      return Response.json({ queued: "o/r#7" });
    }
    gets.push(url.search);
    if (url.searchParams.has("task")) return Response.json({ task });
    return Response.json({ paused: false, running: 1, maxWorkers: 2, config: { repos: ["o/r"] }, tasks: [task] });
  }) as typeof globalThis.fetch;
  const deps = { fetch, env: {}, cwd: home, sleep: async () => {}, startWeb: async () => { throw new Error("must not start"); } };
  return { ctx: { home, out: (text: string) => out.push(text), err: (text: string) => err.push(text) }, deps, posts, gets, out, err };
}

describe("tack superagent", () => {
  it("prints the deployment and one task", async () => {
    const t = setup();
    expect(await run(["status"], t.ctx, t.deps)).toBe(0);
    expect(t.out.join("")).toMatch(/active, 1\/2 workers busy; repos o\/r\n.*o\/r#7 .*running .*Fix it {2}\(PR #9\)/su);
    expect(t.gets).toEqual(["?waiting=1", ""]); // finding tack web asks for as little as there is
    expect(await run(["status", "o/r#7", "--json"], t.ctx, t.deps)).toBe(0);
    expect(t.gets.at(-1)).toBe("?task=o%2Fr%237");
  });

  it("posts enqueue and the control actions, and refuses malformed ones before connecting", async () => {
    const t = setup();
    expect(await run(["enqueue", "o/r#7", "add", "tests", "--driver", "claude"], t.ctx, t.deps)).toBe(0);
    expect(await run(["retry", "o/r#7"], t.ctx, t.deps)).toBe(0);
    expect(await run(["pause"], t.ctx, t.deps)).toBe(0);
    expect(t.posts).toEqual([{ action: "enqueue", repo: "o/r", number: 7, instruction: "add tests", driver: "claude" }, { action: "retry", task: "o/r#7" }, { action: "pause" }]);
    expect(await run(["enqueue", "o/r#7"], t.ctx, t.deps)).toBe(1);
    expect(await run(["cancel", "nope"], t.ctx, t.deps)).toBe(1);
    expect(await run(["enqueue", "o/r#7", "x", "--driver", "gpt"], t.ctx, t.deps)).toBe(1);
    expect(t.posts).toHaveLength(3);
  });

  it("says so, without starting a second tack web, when the running one has no superagent", async () => {
    const t = setup();
    const deps = { ...t.deps, fetch: (async () => Response.json({ error: "Not found" }, { status: 404 })) as typeof globalThis.fetch };
    expect(await run(["status"], t.ctx, deps)).toBe(1);
    expect(t.err.join("")).toContain("does not serve @tack/superagent");
  });
});
