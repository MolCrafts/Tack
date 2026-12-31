/**
 * What a caller of `attach.*` learns about a Session: how its turn ended and
 * whether the log goes on, over logs longer than one answer; that a refused
 * start leaves no Session; and the exit code of every `tack agent` result.
 */
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { Context } from "@deepseek-ai/cordis";
import { AttachInteractions } from "../../packages/attach/src/interactions.js";
import { AttachRemote, type AttachPort } from "../../packages/attach/src/remote.js";
import { AttachService, type AttachContext } from "../../packages/attach/src/service.js";
import { attachRunOutput, resultExitCode, runAgentAction, usageFailure } from "../../packages/tack/src/agent.js";
import { TackMcpServer } from "../../packages/tack/src/serve.js";
import { spawnTack as spawn } from "../helpers.js";

type Event = { seq: number; type: string; data: unknown };
const signal = new AbortController().signal;
const spawnTack = (args: readonly string[]) => spawn(args, { home: mkdtempSync(join(tmpdir(), "tack-attach-")) });
const say = (seq: number, text: string, thinking?: string): Event => ({ seq, type: "assistant/message", data: { message: { content: [...(thinking === undefined ? [] : [{ type: "reasoning", text: thinking }]), { type: "text", text }] } } });
const end = (seq: number, kind = "completed"): Event => ({ seq, type: "turn/end", data: { reason: { kind } } });

/** A host whose one Session has these events; `calls` is what a start did to it. */
function host(events: readonly Event[] = [], running = false) {
  const calls: string[] = [];
  const models = [{ id: "m" }];
  const services: Record<string, unknown> = {
    llm: { listProviders: () => [{ id: "p" }], listModels: async () => models, resolveCallConfig: async ({ reasoningEffort }: { reasoningEffort?: string }) => { if (reasoningEffort === "huge") throw new Error('does not support reasoning effort "huge"'); } },
    permissionPresets: { resolve: (name: string) => { if (name !== "workspace-write") throw new Error("no such preset"); }, set: () => calls.push("permission"), catalog: () => ({ options: [] }) },
  };
  const ctx = {
    agentPresets: { resolve: async (id = "standard") => { if (id !== "standard") throw new Error("unknown"); return { id }; }, serviceFor: () => undefined, list: async () => [] },
    workspaceRegistry: { get: () => ({ id: "w", title: "w", path: "/w" }), list: () => [], archiveSession: async () => { calls.push("archive"); } },
    sessionQuery: { observeSession: async () => ({ events, cursor: events.at(-1)?.seq ?? 0, projections: { values: {} }, [Symbol.dispose]() {} }) },
    sessionController: {
      create: async ({ sessionId }: { sessionId: string }) => { calls.push("create"); return { sessionId }; },
      resolveAgent: async (id: string) => ({ agent: { id, session: {}, ctx: {} } }),
      selectModel: async () => { calls.push("model"); }, rename: async () => {}, prompt: async () => { calls.push("prompt"); return { accepted: true }; },
    },
    waterfall: async () => (running ? [{ kind: "turn" }] : []),
    get: (name: string) => services[name],
  } as unknown as AttachContext;
  return { calls, service: new AttachService(ctx, new AttachInteractions(new Context() as never)) };
}

describe("a Session's log over more than one answer", () => {
  const long = [...Array.from({ length: 250 }, (_, i) => say(i + 1, `m${i + 1}`)), end(251)];

  it("knows that the turn ended although the end is not among the first entries", async () => {
    const { service } = host(long);
    const state = await service.state("s", -1, signal);
    expect([state.outcome, state.truncated, state.entries.length, state.cursor]).toEqual(["completed", true, 200, 200]);
    // It used to look for the end in that part only, and waited out the whole timeout.
    const before = Date.now();
    expect((await service.wait("s", -1, 5_000, signal)).outcome).toBe("completed");
    expect(Date.now() - before).toBeLessThan(2_000);
    expect(await service.state("s", 200, signal)).toMatchObject({ outcome: "completed", truncated: false, cursor: 251 });
    expect(await service.state("s", 251, signal)).toMatchObject({ outcome: null, truncated: false, entries: [] });
  });

  it("never cuts a message from its thinking, which has the same cursor", async () => {
    const { service } = host([...long.slice(0, 199), say(200, "answer", "thinking"), end(201)]);
    const state = await service.state("s", -1, signal);
    expect(state.entries.slice(-2)).toMatchObject([{ kind: "thinking" }, { kind: "assistant", text: "answer" }]);
    expect((await service.state("s", state.cursor, signal)).entries).toMatchObject([{ kind: "turn-end" }]);
  });
});

describe("a start the host refuses", () => {
  const task = { workspace: "w", prompt: "go" };

  it("names what the host does not have, before there is a Session", async () => {
    const { service, calls } = host();
    for (const [choice, said] of [
      [{ model: { provider: "p", model: "other" } }, /model p\/other is not available/], [{ model: { provider: "q", model: "m" } }, /model q\/m/],
      [{ model: { provider: "p", model: "m", reasoningEffort: "huge" } }, /reasoning effort/], [{ permissionPreset: "all" }, /permission preset all/], [{ mode: "odd" }, /mode odd/],
    ] as const) await expect(service.start({ ...task, ...choice }, signal)).rejects.toMatchObject({ code: "bad-request", message: expect.stringMatching(said) });
    expect(calls).toEqual([]);
    await service.start({ ...task, model: { provider: "p", model: "m" }, permissionPreset: "workspace-write" }, signal);
    expect(calls).toEqual(["create", "model", "permission", "prompt"]);
  });

  it("puts away the Session it made when a later step fails, but not one the caller named", async () => {
    const made = host();
    await expect(made.service.start({ ...task, planMode: true }, signal)).rejects.toMatchObject({ code: "unavailable" });
    expect(made.calls).toEqual(["create", "archive"]);
    const named = host();
    const ids = { sessionId: "session-00000000-0000-4000-8000-000000000000", requestId: "00000000-0000-4000-8000-000000000000" };
    await expect(named.service.start({ ...task, ...ids, planMode: true }, signal)).rejects.toMatchObject({ code: "unavailable" });
    expect(named.calls).toEqual(["create"]);
  });

  it("reports a failure it did not expect as attach/failed, without its text", async () => {
    const ctx = new Context(), rpc = new AttachRemote(ctx);
    rpc.install({ catalog: () => Promise.reject(new Error("ENOENT /home/me/.key")) } as unknown as AttachPort);
    const caller = (ctx.extend({ invocation: { peer: { principal: { kind: "owner" } } } } as never) as unknown as { attachRemote: AttachRemote }).attachRemote;
    await expect(caller.agentCatalog(signal)).rejects.toMatchObject({ code: "attach/failed", message: expect.not.stringContaining("key") });
    await ctx.fiber.dispose();
  });
});

describe("tack agent results", () => {
  const state = (status: string, outcome: string | null, extra: object = {}) => ({ status, outcome, truncated: false, cursor: 7, entries: [], interactions: [], ...extra });
  /** A `tack web` that answers each method from its list, the last answer again and again. */
  const web = (answers: Record<string, unknown[]>) => {
    const calls: { method: string; request: { after?: number } }[] = [];
    const fetch = (async (_url: string, init: RequestInit) => {
      const { rpcId, method, payload } = JSON.parse(String(init.body)) as { rpcId: string; method: string; payload: { args: { request: { after?: number } } } };
      const name = method.replace("attach/", ""), list = answers[name] ?? [{}];
      calls.push({ method: name, request: payload.args.request });
      return Response.json({ type: "server-response", rpcId, result: { ok: true, value: list.length > 1 ? list.shift() : list[0] } });
    }) as typeof globalThis.fetch;
    const deps = { home: mkdtempSync(join(tmpdir(), "tack-attach-")), env: { TACK_WEB_URL: "http://w:1" }, fetch };
    return { calls, deps };
  };
  const login = async (deps: ReturnType<typeof web>["deps"]) => {
    await runAgentAction({ mode: "agent", action: "login", launchUrl: "http://w:1/?token=t" }, { ...deps, fetch: async () => new Response(null, { status: 302, headers: { "set-cookie": "c=1" } }) });
    return deps;
  };

  it("reads a long log to its end, so the answer printed is the last one", async () => {
    const { deps, calls } = web({
      startAgentTask: [{ sessionId: "s" }],
      waitAgentSession: [state("idle", null), state("idle", "completed", { truncated: true, cursor: 200, entries: [{ kind: "assistant", text: "first" }] })],
      readAgentSession: [state("idle", "completed", { cursor: 251, entries: [{ kind: "assistant", text: "last" }, { kind: "turn-end" }] })],
    });
    const result = await runAgentAction({ mode: "agent", action: "run", prompt: "go", json: false, wait: 30, body: {} }, await login(deps));
    expect(calls.at(-1)).toEqual({ method: "readAgentSession", request: { sessionId: "s", after: 200 } });
    expect(attachRunOutput(result, false)).toEqual({ stdout: "last\n", stderr: "", exitCode: 0 });
  });

  it("does not call a task done that has not started, or whose turn failed", async () => {
    const { deps } = web({ startAgentTask: [{ sessionId: "s" }], waitAgentSession: [state("idle", null)] });
    const result = await runAgentAction({ mode: "agent", action: "run", prompt: "go", json: false, wait: 0, body: {} }, await login(deps));
    expect(attachRunOutput(result, false)).toMatchObject({ stdout: "", exitCode: 3, stderr: expect.stringContaining("has not started") });
    expect(attachRunOutput({ sessionId: "s", state: state("idle", "error", { entries: [{ kind: "assistant", text: "half" }] }) }, false))
      .toMatchObject({ stdout: "half\n", exitCode: 1, stderr: expect.stringContaining("did not complete: error") });
  });

  it("has one exit code per result, whatever the action", () => {
    const rows: [Parameters<typeof resultExitCode>[0], unknown, number][] = [
      ["wait", state("idle", "completed"), 0], ["wait", state("waiting", null), 3], ["wait", state("running", "completed"), 3], ["wait", state("idle", null), 3], ["wait", state("idle", "aborted"), 1],
      ["send", { accepted: true }, 0], ["send", { state: state("running", null) }, 3], ["send", { state: state("idle", "completed") }, 0],
      ["status", state("running", null), 0], ["invoke", { isError: true }, 1], ["invoke", { isError: false }, 0], ["catalog", {}, 0], ["stop", { stopped: false }, 0],
      ["wait", { status: "idle", cursor: 1 }, 0], // a `tack web` that does not send `outcome` yet
    ];
    for (const [action, result, code] of rows) expect([action, result, resultExitCode(action, result)]).toEqual([action, result, code]);
  });

  it("tells an MCP client that the tool it ran failed", async () => {
    const { deps } = web({ invokeAgentTool: [{ isError: true, text: "no Plan" }] });
    expect(await new TackMcpServer({ ...await login(deps), version: "0" }).call("tack_invoke", { sessionId: "s", tool: "t" })).toMatchObject({ isError: true, structuredContent: { text: "no Plan" } });
  });

  it("answers a wrong command line with exit 2 and the JSON error", async () => {
    expect(usageFailure(["model", "x"], "error: no")).toBeUndefined();
    expect(usageFailure(["run", "--attach"], "error: a task is required")).toEqual({ stdout: "", exitCode: 2 });
    const run = await spawnTack(["agent", "wait"]);
    expect([run.code, JSON.parse(run.stdout)]).toMatchObject([2, { error: { code: "agent/usage", message: expect.stringContaining("session") } }]);
    expect((await spawnTack(["agent", "--help"])).code).toBe(0);
  });
});
