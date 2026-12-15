/**
 * `@tack/attach`: the interaction broker that holds questions, plan reviews
 * and tool approvals for agent-routed Sessions; the condensed transcript; the
 * owner-only `attach.*` Remote methods; and the `tack agent` client.
 */
import { describe, expect, it } from "@rstest/core";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { Context } from "@deepseek-ai/cordis";
import { z } from "zod";
import { AttachError, AttachInteractions, validateAnswer } from "../../packages/attach/src/interactions.js";
import { AttachRemote, type AttachPort } from "../../packages/attach/src/remote.js";
import { condense } from "../../packages/attach/src/service.js";
import { parseTackArgs } from "../../packages/tack/src/cli.js";
import { attachRunOutput, runAgentAction } from "../../packages/tack/src/agent.js";

const review = [{ id: "review", question: "Approve this plan?", detail: "# Plan", options: [{ label: "Approve" }, { label: "Keep planning" }], intent: { kind: "plan-review", approve: "Approve" } }];
const agent = { id: "session-a" };
type Waterfall = (...args: unknown[]) => Promise<unknown>;
const ask = (ctx: Context, request: object, fallback: () => Promise<unknown> = () => Promise.reject(new Error("no browser"))) =>
  (ctx.waterfall as unknown as Waterfall)("user-questions/request", request, fallback);
const approve = (ctx: Context, request: object, fallback: () => Promise<unknown> = () => Promise.resolve("unavailable")) =>
  (ctx.waterfall as unknown as Waterfall)("approval/request", request, fallback);
const tick = () => new Promise((resolve) => setImmediate(resolve));
const broker = () => {
  const ctx = new Context();
  return { ctx, interactions: new AttachInteractions(ctx as never) };
};

describe("attach interactions", () => {
  it("leaves Sessions not routed to the agent with the browser answerer", async () => {
    const { ctx, interactions } = broker();
    const answer = { answers: [{ id: "review", selected: ["Approve"] }] };
    expect(await ask(ctx, { questions: review, agent }, async () => answer)).toEqual(answer);
    expect(await approve(ctx, { agent, toolName: "bash" }, async () => "allowed-once")).toBe("allowed-once");
    expect(interactions.list(agent.id)).toEqual([]);
    await ctx.fiber.dispose();
  });

  it("holds a plan review with its options and accepts only a valid answer batch", async () => {
    const { ctx, interactions } = broker();
    interactions.setRoute(agent.id, "agent");
    const pending = ask(ctx, { questions: review, agent });
    await tick();
    const [held] = interactions.list(agent.id);
    expect(held).toMatchObject({ kind: "question", intent: "plan-review", questions: [{ approve: "Approve", options: [{ label: "Approve" }, { label: "Keep planning" }] }] });
    for (const answers of [[{ id: "review", selected: ["Maybe"] }], [{ id: "review", selected: ["Approve", "Keep planning"] }],
      [{ id: "review", selected: ["Keep planning"], custom: "why" }], []])
      expect(() => interactions.answerQuestion(agent.id, held!.id, { answers })).toThrow(AttachError);
    interactions.answerQuestion(agent.id, held!.id, { answers: [{ id: "review", selected: [], custom: "Add a test step" }] });
    expect(await pending).toEqual({ answers: [{ id: "review", selected: [], custom: "Add a test step" }] });
    expect(interactions.list(agent.id)).toEqual([]);
    await ctx.fiber.dispose();
  });

  it("takes several labels and custom text on a multi-select question", () => {
    const questions = [{ id: "q", question: "Which?", multiSelect: true, options: [{ label: "A" }, { label: "B" }] }];
    expect(validateAnswer(questions, { answers: [{ id: "q", selected: ["A", "B"], custom: "C" }] })).toEqual({ answers: [{ id: "q", selected: ["A", "B"], custom: "C" }] });
    expect(() => validateAnswer(questions, { answers: [{ id: "q", selected: ["A", "A"] }] })).toThrow(AttachError);
  });

  it("hands held requests to the browser unchanged, and withdraws aborted ones", async () => {
    const { ctx, interactions } = broker();
    interactions.setRoute(agent.id, "agent");
    const question = ask(ctx, { questions: review, agent }, async () => ({ answers: [{ id: "review", selected: ["Approve"] }] }));
    const approval = approve(ctx, { agent, toolName: "bash" }, async () => "rejected");
    await tick();
    expect(interactions.list(agent.id)).toHaveLength(2);
    interactions.setRoute(agent.id, "browser");
    expect(await question).toEqual({ answers: [{ id: "review", selected: ["Approve"] }] });
    expect(await approval).toBe("rejected");
    interactions.setRoute(agent.id, "agent");
    const abort = new AbortController();
    const cancelled = approve(ctx, { agent, toolName: "bash", signal: abort.signal });
    const allowed = approve(ctx, { agent, toolName: "bash", callId: "call-1", reason: "escalate" });
    await tick();
    const held = interactions.list(agent.id).find((row) => row.kind === "approval" && "callId" in row && row.callId === "call-1")!;
    expect(held).toMatchObject({ toolName: "bash", reason: "escalate", options: ["allow", "reject"] });
    interactions.decideApproval(agent.id, held.id, "allow");
    abort.abort(new Error("turn stopped"));
    expect(await allowed).toBe("allowed-once");
    expect(await cancelled).toBe("cancelled");
    expect(interactions.list(agent.id)).toEqual([]);
    await ctx.fiber.dispose();
  });
});

describe("condensed transcript", () => {
  it("keeps user, assistant, thinking, tool, plan and turn facts after the cursor and clips long output", () => {
    const entries = condense([
      { seq: 1, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "old" }] } },
      { seq: 2, type: "user/message", data: { source: { kind: "user" }, content: [{ type: "text", text: "Make a plan" }] } },
      { seq: 3, type: "user/message", data: { source: { kind: "runtime-context" }, content: [{ type: "text", text: "hidden" }] } },
      { seq: 4, type: "plan/mode", data: { active: true } },
      { seq: 5, type: "assistant/message", data: { message: { content: [{ type: "reasoning", text: "think" }, { type: "text", text: "Plan ready" }] } } },
      { seq: 6, type: "tool/call", data: { callId: "c1", name: "bash", arguments: "{\"command\":\"ls\"}" } },
      { seq: 7, type: "tool/result", data: { message: { toolCallId: "c1", isError: true, content: [{ type: "text", text: "x".repeat(5000) }] } } },
      { seq: 8, type: "turn/end", data: { reason: { kind: "completed" } } },
    ], 1);
    expect(entries.map((entry) => entry.kind)).toEqual(["user", "plan-mode", "thinking", "assistant", "tool-call", "tool-result", "turn-end"]);
    expect(entries[5]).toMatchObject({ isError: true });
    expect((entries[5] as { output: string }).output).toMatch(/more characters\]$/u);
  });
});

describe("attach Remote methods", () => {
  const remote = (service: Partial<AttachPort>, principal = "owner") => {
    const ctx = new Context(), rpc = new AttachRemote(ctx);
    const release = rpc.install(service as AttachPort);
    const caller = (ctx.extend({ invocation: { peer: { principal: { kind: principal } } } } as never) as unknown as { attachRemote: AttachRemote }).attachRemote;
    return { ctx, caller, release };
  };
  const signal = () => new AbortController().signal;

  it("is owner-only and maps each single request onto the service", async () => {
    const calls: unknown[][] = [];
    const record = (name: string) => (...args: unknown[]) => { calls.push([name, ...args.filter((arg) => !(arg instanceof AbortSignal))]); return Promise.resolve({ name }); };
    const service = { catalog: record("catalog"), start: record("start"), state: record("state"), wait: record("wait"), message: record("message"),
      setPlanMode: record("setPlanMode"), setRoute: record("setRoute"), answer: record("answer"), stop: record("stop") } as unknown as AttachPort;
    const { ctx, caller } = remote(service);
    await caller.agentCatalog(signal());
    await caller.startAgentTask({ workspace: "/w", prompt: "go", planMode: true }, signal());
    await caller.readAgentSession({ sessionId: "s", after: 7 }, signal());
    await caller.waitAgentSession({ sessionId: "s" }, signal());
    await caller.sendAgentMessage({ sessionId: "s", text: "more", delivery: "steer" }, signal());
    await caller.setAgentPlanMode({ sessionId: "s", active: true }, signal());
    await caller.routeAgentInteractions({ sessionId: "s", route: "browser" }, signal());
    await caller.answerAgentInteraction({ sessionId: "s", interactionId: "q-1", selected: ["Approve"] }, signal());
    await caller.stopAgentSession({ sessionId: "s" }, signal());
    expect(calls).toEqual([["catalog"], ["start", { workspace: "/w", prompt: "go", planMode: true }], ["state", "s", 7], ["wait", "s", -1, 30000],
      ["message", "s", { text: "more", delivery: "steer" }], ["setPlanMode", "s", true], ["setRoute", "s", "browser"],
      ["answer", "s", "q-1", { selected: ["Approve"] }], ["stop", "s"]]);
    await expect(caller.waitAgentSession({ sessionId: "s", timeoutMs: 120000 }, signal())).rejects.toMatchObject({ code: "gateway/bad-request" });
    await expect(caller.setAgentPlanMode({ sessionId: "s", active: "yes" as never }, signal())).rejects.toMatchObject({ code: "gateway/bad-request" });
    await expect(remote(service, "guest").caller.agentCatalog(signal())).rejects.toMatchObject({ code: "attach/denied" });
    await ctx.fiber.dispose();
  });

  it("keeps stable error codes and ends a pending wait on release", async () => {
    const zod = (() => { try { z.object({ prompt: z.string() }).strict().parse({}); } catch (error) { return error; } })();
    const { ctx, caller, release } = remote({
      catalog: () => Promise.reject(new AttachError("not-found", "No Session has this id")),
      start: () => Promise.reject(zod),
      stop: () => { throw new AttachError("conflict", "busy"); },
      wait: (_id, _after, _timeout, own) => new Promise((_resolve, reject) => own.addEventListener("abort", () => reject(own.reason), { once: true })),
    });
    await expect(caller.agentCatalog(signal())).rejects.toMatchObject({ code: "attach/not-found", message: "No Session has this id" });
    await expect(caller.startAgentTask({} as never, signal())).rejects.toMatchObject({ code: "gateway/bad-request" });
    await expect(caller.stopAgentSession({ sessionId: "s" }, signal())).rejects.toMatchObject({ code: "attach/conflict" });
    const pending = caller.waitAgentSession({ sessionId: "s" }, signal());
    release();
    await expect(pending).rejects.toMatchObject({ code: "attach/closed" });
    await expect(caller.agentCatalog(signal())).rejects.toMatchObject({ code: "attach/unavailable" });
    await ctx.fiber.dispose();
  });
});

describe("tack run --attach and tack agent", () => {
  it("parses one invocation per action", () => {
    expect(parseTackArgs(["run", "--attach", "--workspace", "/w", "--plan", "--mode", "ptc", "--permission", "workspace-write",
      "--model", "anthropic/claude-x@high", "--route", "browser", "--wait", "900", "--json", "add", "tests"])).toEqual({
      mode: "agent", action: "run", prompt: "add tests", json: true, wait: 900, body: { workspace: "/w", mode: "ptc", planMode: true, permissionPreset: "workspace-write",
        model: { provider: "anthropic", model: "claude-x", reasoningEffort: "high" }, route: "browser" } });
    expect(parseTackArgs(["run", "--attach", "--url", "http://127.0.0.1:1", "--session-id", "s", "--plan", "go", "on"]))
      .toEqual({ mode: "agent", action: "run", url: "http://127.0.0.1:1", sessionId: "s", prompt: "go on", json: false, body: { planMode: true } });
    expect(parseTackArgs(["agent", "--url", "http://127.0.0.1:1", "wait", "s", "--after", "12", "--timeout", "5"]))
      .toEqual({ mode: "agent", url: "http://127.0.0.1:1", action: "wait", sessionId: "s", after: 12, timeout: 5 });
    expect(parseTackArgs(["agent", "answer", "s", "q", "--option", "A", "--option", "B"])).toMatchObject({ body: { selected: ["A", "B"] } });
    expect(parseTackArgs(["agent", "answer", "s", "a", "--reject"])).toMatchObject({ body: { decision: "reject" } });
    expect(parseTackArgs(["agent", "plan", "s", "off"])).toMatchObject({ action: "plan", active: false });
    for (const argv of [["agent", "start", "go"], ["run", "--attach"], ["run", "--attach", "--model", "bad", "go"], ["run", "--plan", "go"],
      ["run", "--attach", "--profile", "x", "go"], ["run", "--attach", "--session-id", "s", "--mode", "ptc", "go"], ["run", "--attach", "--wait", "go"],
      ["run", "--attach", "--route", "nobody", "go"], ["run", "--attach", "--bogus", "go"],
      ["agent", "answer", "s", "q", "--allow", "--option", "A"], ["agent", "plan", "s", "maybe"], ["agent", "wait", "s", "--timeout", "500"]])
      expect(() => parseTackArgs(argv)).toThrow();
  });

  it("logs in once, keeps the owner cookie private, and calls attach over the Gateway carrier", async () => {
    const home = await mkdtemp(join(tmpdir(), "tack-agent-"));
    try {
      await expect(runAgentAction({ mode: "agent", action: "catalog" }, { home })).rejects.toMatchObject({ code: "agent/not-logged-in" });
      await runAgentAction({ mode: "agent", action: "login", launchUrl: "http://127.0.0.1:9/?token=secret" },
        { home, fetch: async () => new Response(null, { status: 302, headers: { "set-cookie": "dsh_x=signed; Path=/; HttpOnly" } }) });
      expect((await stat(join(home, "agent-auth.json"))).mode & 0o777).toBe(0o600);
      expect(await readFile(join(home, "agent-auth.json"), "utf8")).not.toContain("secret");
      const calls: { method: string; request: unknown; cookie: string }[] = [];
      let waits = 0;
      const fetch = (async (url: string, init: RequestInit) => {
        const body = JSON.parse(String(init.body)) as { rpcId: string; method: string; payload: { args: { request?: { sessionId?: string } } } };
        expect(new URL(url).pathname).toBe("/api/" + body.method);
        calls.push({ method: body.method, request: body.payload.args.request, cookie: (init.headers as Record<string, string>).cookie! });
        const ok = (value: unknown) => Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: true, value } });
        if (body.payload.args.request?.sessionId === "bad") return Response.json({ type: "server-response", rpcId: body.rpcId, result: { ok: false, error: { code: "attach/not-found", message: "No Session has this id" } } });
        if (body.payload.args.request?.sessionId === "old") return new Response("not found", { status: 404 });
        if (body.method === "attach/waitAgentSession") return ok({ status: ++waits === 1 ? "running" : "idle", cursor: 9 });
        if (body.method === "attach/startAgentTask") return ok({ sessionId: "session-1" });
        return ok({ cursor: 4 });
      }) as typeof globalThis.fetch;
      const started = await runAgentAction({ mode: "agent", action: "run", prompt: "-", json: true, body: { planMode: true } },
        { home, fetch, cwd: "/work/here", input: Readable.from(["Plan the experiment\n"]) });
      expect(started).toEqual({ sessionId: "session-1", state: { status: "idle", cursor: 9 } });
      await runAgentAction({ mode: "agent", action: "answer", sessionId: "session-1", interactionId: "q-1", body: { selected: ["Approve"] } }, { home, fetch });
      expect(calls.map((call) => call.method)).toEqual(["attach/startAgentTask", "attach/waitAgentSession", "attach/waitAgentSession", "attach/answerAgentInteraction"]);
      expect(calls[0]!.request).toEqual({ workspace: "/work/here", createWorkspace: true, planMode: true, prompt: "Plan the experiment" });
      expect(calls.every((call) => call.cookie === "dsh_x=signed")).toBe(true);
      await expect(runAgentAction({ mode: "agent", action: "status", sessionId: "bad" }, { home, fetch }))
        .rejects.toMatchObject({ code: "agent/request-failed", detail: { detail: { code: "attach/not-found" } } });
      await expect(runAgentAction({ mode: "agent", action: "status", sessionId: "old" }, { home, fetch })).rejects.toMatchObject({ code: "agent/unavailable" });
    } finally {
      await rm(home, { recursive: true, force: true });
    }
  });
});

describe("tack run --attach output", () => {
  const state = (status: string, extra: object = {}) => ({ sessionId: "s", state: { status, cursor: 7, entries: [], interactions: [], ...extra } });
  it("prints the answer like a local run and exits 0 when the turn ended", () => {
    expect(attachRunOutput(state("idle", { entries: [{ kind: "assistant", text: "first" }, { kind: "tool-call" }, { kind: "assistant", text: "Done." }] }), false))
      .toEqual({ stdout: "Done.\n", stderr: "", exitCode: 0 });
  });
  it("prints the plan and how to answer, and exits 3, when the session waits", () => {
    const output = attachRunOutput(state("waiting", { interactions: [
      { id: "q-1", kind: "question", intent: "plan-review", questions: [{ question: "Approve?", detail: "# Plan", options: [{ label: "Approve" }, { label: "Keep planning" }] }] },
      { id: "a-1", kind: "approval", toolName: "bash" }] }), false);
    expect(output.exitCode).toBe(3);
    expect(output.stdout).toBe("# Plan\n");
    expect(output.stderr).toContain('tack agent answer s q-1 --option "Approve" | "Keep planning"');
    expect(output.stderr).toContain("tool approval (bash): tack agent answer s a-1 --allow | --reject");
  });
  it("says how to follow a task still running at --wait, and keeps JSON whole with --json", () => {
    expect(attachRunOutput(state("running"), false)).toMatchObject({ exitCode: 3, stderr: expect.stringContaining("tack agent wait s --after 7") });
    expect(JSON.parse(attachRunOutput(state("running"), true).stdout)).toEqual(state("running"));
  });
});

describe("attach as a DSH plugin", () => {
  it("ships its own bundle row and needs only DSH services, so any DSH web host can load it", async () => {
    const root = join(import.meta.dirname, "../../packages/attach");
    const manifest = JSON.parse(await readFile(join(root, "package.json"), "utf8")) as { name: string; dsh?: { bundle?: { patch?: string } }; dependencies?: Record<string, string> };
    expect(manifest.dsh?.bundle?.patch).toBe("./cordis.patch.yml");
    const patch = await readFile(join(root, "cordis.patch.yml"), "utf8");
    expect(patch).toMatch(/- id: attach\n\s+name: '@tack\/attach'/);
    expect(Object.keys(manifest.dependencies ?? {}).filter((name) => name.startsWith("@tack/"))).toEqual([]);
    const plugin = await import("../../packages/attach/src/index.js");
    expect(plugin.name).toBe("attach");
    expect(plugin.inject).toEqual(["sessionController", "sessionQuery", "workspaceRegistry", "agentPresets", "agents"]);
  });
});
