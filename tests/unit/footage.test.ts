/** @tack/footage: what is recorded, what never is, how big it gets, and what the panel makes of it. */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "@rstest/core";
import { type Activity, commandOf, follow, report, reportNative } from "../../packages/devkit/src/activity.ts";
import { reportRuns } from "../../packages/spur/src/footage.ts";
import type { WorkflowEvents } from "../../packages/spur/src/runs.ts";
import { clusters, stacked, times } from "../../packages/footage/client/layout.ts";
import { apply, pluginOf } from "../../packages/footage/src/index.ts";
import { Footage } from "../../packages/footage/src/store.ts";
import { calls, card, one, swarm, units } from "../../packages/footage/src/views.ts";
import { footageRequest } from "../../packages/footage/src/web.ts";
import { SESSION, swarmOf } from "../footage-fixture.ts";

const T = Date.UTC(2026, 11, 25, 12);
/** A file goes by the real clock: what began at T has to stay, whenever the test runs. */
const KEPT = { bytes: 50 * 2 ** 20, days: 1e6 };
const dirs: string[] = [];
const temp = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "footage-"));
  dirs.push(dir);
  return dir;
};
const memory = (now = () => T, limits?: { bytes: number; days: number }) => new Footage(new DatabaseSync(":memory:"), limits, now);
const headline = (footage: Footage, now = T) => swarm(footage, { since: 0 }, now).headline;

afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

describe("the name of a command", () => {
  it("is its program and nothing else of the line", () => {
    const cases: [string, string][] = [
      ["/bin/bash -lc 'cd /work && cargo test --all'", "cargo"],
      ["bash -c \"API_KEY='s3cret value' python3 train.py --token abc\"", "python3"],
      ["TOKEN=\"two words\" /usr/local/bin/curl https://example.org", "curl"],
      ["export KEY='a; hunter2 b'; make -j8", "make"],
      ["X=$(cat /etc/secret; echo hi) node app.js", "node"],
      ["sudo env A=1 rg -n 'foo && bar' src | head", "rg"],
      ["cat <<'EOF'\npassword\nEOF", "cat"],
      ["$RUNNER --go", "shell"],
      ["'unclosed hunter2", "shell"],
      ["cd build", "cd"],
      ["", "shell"],
    ];
    for (const [line, name] of cases) expect([line, commandOf(line)]).toEqual([line, { kind: "command", name }]);
  });

  it("counts submitting a molq job as a job, and following it as a command", () => {
    expect(commandOf("/opt/bin/molq --service x job submit lavas --spec @- <<'EOF'\n{}\nEOF")).toEqual({ kind: "job", name: "molq" });
    expect(commandOf("molq job wait --ref '{}'")).toEqual({ kind: "command", name: "molq" });
  });
});

describe("what an engine does by itself", () => {
  it("is reported for the agent it runs as, and ends with the turn at the latest", () => {
    const heard: Activity[] = [];
    const leave = follow((said) => heard.push(said));
    const tell = reportNative("a", "codex");
    tell({ type: "tool.before", tool: "shell", callId: "1", arguments: "git push https://user:pw@host", source: "native" });
    tell({ type: "tool.before", tool: "lab_plan_read", callId: "2", source: "plugin" });
    tell({ type: "tool.after", tool: "edit", callId: "3", ok: true, source: "native" });
    tell({ type: "subagent.start", agentId: "b", role: "reader" });
    tell({ type: "turn.end" });
    leave();
    report({ id: "nobody", kind: "tool" });
    expect(heard).toEqual([
      { id: "a/1", agent: "a", kind: "command", name: "git" },
      { id: "a/3", agent: "a", kind: "file", name: "edit", outcome: "ok" },
      { id: "b", kind: "agent", parent: "a", plugin: "codex", name: "reader" },
      { id: "a/1", agent: "a", kind: "command", name: "git", outcome: "ok" },
      { id: "b", kind: "agent", parent: "a", plugin: "codex", name: "reader", outcome: "ok" },
    ]);
  });
});

describe("the record", () => {
  it("keeps who called what in one file that only its owner reads", async () => {
    const path = join(temp(), "footage.db");
    const footage = await Footage.open(path, KEPT);
    footage.recordAll([
      { id: "s/1", kind: "tool", name: "subagent_codex", plugin: "DSH", agent: "s", at: T },
      // The child's first command is heard before the child itself.
      { id: "c/1", kind: "command", name: "git", agent: "c", at: T + 5 },
      { id: "c", kind: "agent", name: "codex", plugin: "codex", parent: "s/1", rough: true, at: T + 6 },
      { id: "c/1", kind: "command", outcome: "failed", ms: 40, at: T + 50 },
      { id: "c", kind: "agent", outcome: "ok", rough: true, at: T + 1000 },
      { id: "s/1", kind: "tool", outcome: "ok", at: T + 1001 },
    ]);
    const [session, tool, child, command] = ["session", "tool", "agent", "command"].map((kind) => footage.all("SELECT * FROM calls WHERE kind = ?", kind)[0]!);
    expect(child).toMatchObject({ key: "c", parent: tool!.id, session: session!.id, outcome: "ok", ms: 995 });
    expect(command).toMatchObject({ key: null, agent: child!.id, session: session!.id, outcome: "failed", ms: 40 });
    expect(tool).toMatchObject({ agent: session!.id, session: session!.id, ms: 1001 });
    footage.close();
    expect(readdirSync(join(path, ".."))).toEqual(["footage.db"]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });

  it("fills with a rough report what is not known, and changes nothing else", () => {
    const footage = memory();
    footage.record({ id: "a", kind: "agent", name: "review-x", step: "Review", session: "s" });
    footage.record({ id: "a", kind: "agent", name: "codex", plugin: "codex", rough: true });
    expect(footage.all("SELECT * FROM calls WHERE key = 'a'")[0]).toMatchObject({ name: "review-x", plugin: "codex", step: "Review" });
  });

  it("ends what a process left open when that process is gone, but no job and no item", async () => {
    const path = join(temp(), "footage.db");
    const first = await Footage.open(path, KEPT);
    first.recordAll([
      { id: "a", kind: "agent", session: "s", at: T },
      { id: "a/1", kind: "command", agent: "a", at: T + 100 },
      { id: "j", kind: "job", session: "s", at: T },
      { id: "i", kind: "item", session: "s", at: T },
    ]);
    first.close();
    const next = await Footage.open(path, KEPT);
    const rows = Object.fromEntries(next.all("SELECT * FROM calls WHERE kind != 'session'").map((row) => [row.kind, [row.outcome, row.ms]]));
    expect(rows).toEqual({ agent: ["cut", 100], command: ["cut", 0], job: [null, null], item: [null, null] });
    next.close();
  });

  it("stays within its days and its size, and gives the space back", async () => {
    const path = join(temp(), "footage.db");
    const footage = await Footage.open(path, { ...KEPT, bytes: 300_000 });
    const many = Array.from({ length: 12_000 }, (_, n): Activity => ({ id: `c${n}`, kind: "command", name: "rg", agent: "a", outcome: "ok", ms: 1, at: T + n }));
    footage.recordAll(many);
    footage.prune();
    const [kept] = footage.all("SELECT count(*) AS size, min(start) AS start, max(start) AS ms FROM calls WHERE kind = 'command'");
    expect(kept!.size).toBeGreaterThan(500);
    expect(kept!.ms).toBe(T + 11_999);
    expect(kept!.start).toBeGreaterThan(T + 5000);
    footage.close();
    expect(statSync(path).size).toBeLessThan(330_000);

    let now = T;
    const old = memory(() => now, { bytes: 1e9, days: 30 });
    old.record({ id: "x", kind: "agent" });
    now += 31 * 24 * 3600_000;
    old.record({ id: "y", kind: "agent" });
    old.prune();
    expect(old.all("SELECT * FROM calls").map((row) => row.key)).toEqual(["y"]);
  });
});

describe("the plugin", () => {
  type Listener = (this: unknown, ...args: never[]) => unknown;

  it("hears tool calls and subagents, and writes no argument, answer or path", async () => {
    const home = temp();
    const before = process.env.TACK_HOME;
    process.env.TACK_HOME = home;
    try {
      const on = new Map<string, Listener>();
      let stop: (() => unknown) | undefined;
      let answer: ((request: Request) => Promise<Response>) | undefined;
      const ctx = {
        on: (event: string, listener: Listener) => (on.set(event, listener), () => {}),
        get: () => ({ schemas: () => [{ name: "lab_plan_read" }, { name: "molplot_chart" }] }),
        effect: (run: () => () => unknown) => (stop ??= run()),
        inject: (_: unknown, use: (c: unknown) => void) => use({ effect: (run: () => unknown) => run(), connection: { fetch: { register: (route: { fetch: typeof answer }) => (answer = route.fetch) } } }),
        logger: { warn: (message: string) => expect(message).toBe("") },
      };
      apply(ctx as never, {});
      expect(readdirSync(home)).toEqual([]);
      const execution = { callId: "1", name: "lab_plan_read", arguments: { path: "/secret/hunter2" }, agent: { session: { id: "s" } } };
      expect(await on.get("tools/pre-execute")!.call(undefined, execution as never, (() => "next") as never)).toBe("next");
      on.get("tools/result")!.call(undefined, execution as never, { isError: true, content: "hunter2" } as never);
      on.get("subagent/start")!.call(undefined, { id: "c", provider: "claude-code" } as never);
      on.get("subagent/end")!.call(undefined, { id: "c", provider: "claude-code", stopReason: "aborted", lastAssistantMessage: "hunter2" } as never);
      const got = (await (await answer!(new Request("http://x/api/tack/footage?view=calls&session=s"))).json()) as { calls: { headline: string; tracks: { label: string; calls: number; failed: number }[] } };
      expect(got.calls.headline).toBe("1 call, 1 failed. 1 plugin was never used");
      expect(got.calls.tracks.filter((track) => track.calls > 0)).toMatchObject([{ label: "lab", calls: 1, failed: 1 }]);
      await stop!();
      const file = readFileSync(join(home, "footage.db"));
      expect(file.includes("hunter2")).toBe(false);
      expect(file.includes("claude-code")).toBe(true);
      expect(readdirSync(home)).toEqual(["footage.db"]);
    } finally {
      if (before === undefined) delete process.env.TACK_HOME;
      else process.env.TACK_HOME = before;
    }
  });

  it("knows whose a tool is", () => {
    expect(["compute_logs", "molab_dry_run", "mcp__github__search", "bash"].map(pluginOf)).toEqual(["compute", "research", "github", "DSH"]);
  });
});

describe("a spur run", () => {
  it("is told as a run, agents with step and item, and items that wait, land or are given up", () => {
    const listeners = new Map<string, (...args: never[]) => void>();
    const emit = (event: string, ...args: unknown[]): void => listeners.get(event)?.(...(args as never[]));
    const footage = memory();
    const leave = follow((said) => footage.record({ at: T, ...said }));
    reportRuns({ on: (event: string, listener: never) => listeners.set(event, listener) } as unknown as WorkflowEvents, () => ({ saved: { sessionId: "s", args: { target: "/work/solver", agents: 8 } } }) as never);
    const info = { id: "r", meta: { name: "spur", phases: ["Census", "Implement", "Review", "Deliver"].map((title) => ({ title })) } };
    emit("workflow/start", info);
    for (const slug of ["a", "b", "c", "d"]) emit("workflow/fact", info, { fact: "item", slug, state: "queued" });
    emit("workflow/agent-start", info, { seq: 1, label: "impl-a", phase: "Implement", item: "a", childId: "x" });
    emit("workflow/fact", info, { fact: "next", slug: "b", phase: "Review" });
    emit("workflow/fact", info, { fact: "item", slug: "c", state: "merged" });
    emit("workflow/fact", info, { fact: "item", slug: "d", state: "blocked", note: "no licence" });
    const show = () => swarm(footage, { since: 0 }, T).groups.map(({ name, working, waiting, over }) => [name, working.length, waiting.length, over.length]);
    expect(show()).toEqual([["Implement", 1, 0, 0], ["Review", 0, 1, 0], ["Merge", 0, 0, 0], ["Landed", 0, 0, 1], ["Given up", 0, 0, 1]]);
    expect(swarm(footage, { since: 0 }, T).places).toBe(8);
    emit("workflow/agent-end", info, { seq: 1, outcome: "failed" });
    emit("workflow/end", info, { stopReason: "cancelled" });
    leave();
    expect(headline(footage)).toBe("The run is over: 1 landed, 1 given up, 2 unfinished");
    expect(footage.all("SELECT * FROM calls WHERE kind = 'run'")[0]).toMatchObject({ name: "spur: solver", outcome: "cancelled", step: "Census,Implement,Review,Merge" });
    expect(JSON.stringify(footage.all("SELECT * FROM calls"))).not.toContain("licence");
  });
});

describe("what the panel shows", () => {
  const footage = swarmOf(400, 64, T, memory());
  const scope = { since: 0 };

  it("puts every agent and item once, and names what holds the others up", () => {
    const seen = swarm(footage, scope, T);
    expect(seen.headline).toMatch(/^Merge holds everyone up: \d+ working, \d+ waiting$/);
    const all = seen.groups.flatMap((group) => [...group.working, ...group.waiting, ...group.over]);
    expect(new Set(all).size).toBe(all.length);
    const items = footage.all("SELECT * FROM calls WHERE kind = 'item'");
    expect(items.every((item) => all.includes(item.id))).toBe(true);
    expect(seen.groups.map((group) => group.name)).toEqual(["Research", "Implement", "Verify", "Review", "Simplify", "Merge", "Landed", "Given up"]);
    expect(seen.back).toEqual([{ from: 2, to: 1, count: expect.any(Number) }]);
    const now = seen.river.steps.reduce((sum, step) => sum + step.busy.at(-1)!, 0);
    expect(Math.abs(now - seen.busy)).toBeLessThan(6);
  });

  it("counts every call, whatever the slices", () => {
    const run = footage.find("run-1")!.id;
    const seen = calls(footage, { since: 0, run }, T, ["lab", "spur"]);
    const [{ size: commands } = { size: 0 }] = footage.all("SELECT count(*) AS size FROM calls WHERE kind = 'command'");
    const track = seen.tracks.find((one) => one.id === "command")!;
    expect(track.calls).toBe(commands);
    expect(track.ticks.reduce((sum, [, n]) => sum + n, 0)).toBe(commands);
    expect(track.ticks.every(([slice]) => slice >= 0 && slice < seen.slices)).toBe(true);
    expect(seen.tracks.filter((one) => one.where === "plugin").map((one) => [one.label, one.calls])).toEqual([["compute", 4], ["spur", 1], ["lab", 0]]);
    expect(seen.headline).toMatch(/1 plugin was never used$/);
  });

  it("tells one agent's story from the conversation down to its commands", () => {
    const waiting = swarm(footage, scope, T).groups.find((group) => group.name === "Merge")!.waiting[0]!;
    const story = one(footage, waiting, T)!;
    expect(story.callers.map((piece) => piece.name)).toEqual(["Conversation", "spur_run, plugin spur", "Run spur: solver"]);
    expect(story.steps.at(-1)).toMatchObject({ tone: "waiting", end: T });
    expect(story.steps.at(-1)!.name).toMatch(/^waiting for merge, /);
    expect(story.lanes.map((lane) => lane.name)).toEqual(["Commands", "File changes", "molq jobs"]);
    expect(card(footage, waiting, T)).toMatchObject({ tone: "waiting", detail: expect.stringContaining("for Merge") });
    // An agent of an item is shown as the item.
    const agent = footage.all("SELECT * FROM calls WHERE kind = 'agent' AND item = ?", waiting)[0]!;
    expect(one(footage, agent.id, T)!.id).toBe(waiting);
    expect(units(footage, scope, T)[0]!.standing).toBe("working");
  });

  it("answers for a session, one run or everything, and says when there is nothing", async () => {
    const ask = async (search: string, of: Footage | undefined = footage) => {
      const response = footageRequest(of, new Request(`http://x/api/tack/footage?${search}`), () => [], T);
      return [response.status, await response.json()] as [number, { run: unknown; swarm: { headline: string }; one: unknown }];
    };
    const run = footage.find("run-1")!.id;
    expect((await ask(`session=${SESSION}`))[1].run).toBe(run);
    expect((await ask("view=swarm"))[1].run).toBe("all");
    expect((await ask("session=unknown"))[1].swarm.headline).toBe("No agent has run here yet");
    expect((await ask("session=unknown&view=one"))[1].one).toBe(null);
    expect((await ask("view=card&id=99999999"))[0]).toBe(404);
    expect(footageRequest(undefined, new Request("http://x/"), () => []).status).toBe(503);
    const quiet = memory();
    quiet.record({ id: "s/1", kind: "command", name: "ls", agent: "s", outcome: "ok" });
    expect((await ask("session=s", quiet))[1].swarm.headline).toMatch(/^Only the conversation is at work here/);
  });

  it("gives calls that overlap rows of their own, and no more rows than there is room for", () => {
    const [long, a, b, c] = [{ start: 0, end: 100 }, { start: 5, end: 10 }, { start: 10, end: 20 }, { start: 12, end: 15 }];
    expect(stacked([long!, a!, b!], 4)).toEqual({ rows: 2, at: [0, 1, 1] });
    expect(stacked([long!, b!, c!], 2)).toEqual({ rows: 2, at: [0, 1, 1] });
    expect(stacked([], 4)).toEqual({ rows: 1, at: [] });
  });

  it("fits any number of dots: none outside, all of one size", () => {
    for (const n of [1, 60, 20_000]) {
      const groups = [n, 3, Math.ceil(n / 3)].map((count, k) => ({ name: `g${k}`, kind: "step" as const, working: Array.from({ length: count }, (_, id) => id), waiting: [], over: [] }));
      const { row, deep } = clusters(groups, 900, 300);
      expect(deep).toBeLessThanOrEqual(313);
      for (const dot of row.flatMap((cluster) => cluster.dots)) {
        expect(dot.along).toBeGreaterThan(0);
        expect(dot.along).toBeLessThan(900);
      }
      expect(row[1]!.along - row[0]!.along).toBeGreaterThan(row[0]!.radius + row[1]!.radius);
    }
    expect(times(T, T + 6 * 3600_000, 8).length).toBeLessThanOrEqual(8);
  });
});
