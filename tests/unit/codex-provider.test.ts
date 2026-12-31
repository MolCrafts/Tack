/**
 * `@tack/codex` against a scripted app-server: the protocol round trip, what a
 * failure says, unattended answers to server requests, and structured output.
 */
import { describe, expect, it } from "@rstest/core";
import { PassThrough } from "node:stream";
import { createInterface } from "node:readline";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { recordTarget } from "../../packages/codex/src/record.js";
import { parseConfig, sandboxed } from "../../packages/codex/src/index.js";
import type { AgentOrder } from "../../packages/devkit/src/index.js";
import { retryDelayMs, runPatiently, settleTurn, startCodexRun } from "../../packages/codex/src/run.js";
import { CodexAppServer, isTransient } from "../../packages/codex/src/wire.js";

type Message = { id?: number | string; method?: string; params?: Record<string, unknown>; result?: unknown };

/** A scripted app-server: `on(method)` answers a client request; `send` pushes a frame. */
function fakeServer() {
  const toClient = new PassThrough();
  const fromClient = new PassThrough();
  const handlers = new Map<string, (params: Record<string, unknown>, id: number | string) => void>();
  const replies = new Map<number | string, (result: unknown) => void>();
  const received: Message[] = [];
  let nextId = 1000;
  const send = (message: object): void => {
    toClient.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  };
  createInterface({ input: fromClient }).on("line", (line) => {
    const message = JSON.parse(line) as Message;
    received.push(message);
    if (message.method !== undefined && message.id !== undefined) handlers.get(message.method)?.(message.params ?? {}, message.id);
    else if (message.method === undefined && message.id !== undefined) replies.get(message.id)?.(message.result);
  });
  return {
    stdout: toClient,
    stdin: fromClient,
    received,
    on(method: string, handler: (params: Record<string, unknown>, id: number | string) => void) {
      handlers.set(method, handler);
    },
    reply(id: number | string, result: unknown) {
      send({ id, result });
    },
    fail(id: number | string, message: string) {
      send({ id, error: { code: -32600, message } });
    },
    notify(method: string, params: object) {
      send({ method, params });
    },
    /** Send a server request and resolve with the client's answer. */
    ask(method: string, params: object): Promise<unknown> {
      const id = nextId++;
      const answered = new Promise<unknown>((resolve) => replies.set(id, resolve));
      send({ id, method, params });
      return answered;
    },
  };
}

const THREAD = "thr-1";
const TURN = "turn-1";
const signal = () => new AbortController().signal;

function handshake(server: ReturnType<typeof fakeServer>, model = "gpt-6-sol"): void {
  server.on("initialize", (_params, id) => server.reply(id, { userAgent: "codex/0.174.0", codexHome: "/tmp/codex", platformFamily: "unix", platformOs: "macos" }));
  server.on("thread/start", (_params, id) => server.reply(id, { thread: { id: THREAD, ephemeral: true }, model }));
}

const agentMessage = (text: string, phase: string | null) => ({
  threadId: THREAD,
  turnId: TURN,
  completedAtMs: 0,
  item: { type: "agentMessage", id: `m-${text}`, text, phase, memoryCitation: null, delivery: null, questions: null },
});
const usage = { total: { totalTokens: 30, inputTokens: 20, cachedInputTokens: 5, cacheWriteInputTokens: 0, outputTokens: 10, reasoningOutputTokens: 2 } };
const completed = (status: string, error: object | null = null) => ({ threadId: THREAD, turn: { id: TURN, status, error, items: [] } });

async function connect(server: ReturnType<typeof fakeServer>, mode: "never" | "approve-for-me" = "never") {
  const client = new CodexAppServer(server.stdout, server.stdin);
  await client.initialize("0.1.0", signal());
  await client.startThread({ cwd: "/work", ephemeral: true, permissionMode: mode }, signal());
  return client;
}

describe("@tack/codex wire", () => {
  it("runs one ephemeral thread and returns the final answer and token usage", async () => {
    const server = fakeServer();
    handshake(server);
    server.on("turn/start", (_params, id) => {
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      server.notify("item/completed", agentMessage("thinking aloud", "commentary"));
      server.notify("item/completed", agentMessage("The plan is ready.", "final_answer"));
      server.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { ...usage, last: usage.total, modelContextWindow: null } });
      server.notify("turn/completed", completed("completed"));
    });
    const client = await connect(server, "approve-for-me");
    const outcome = await client.runTurn(["plan it"], {}, signal());
    expect(outcome).toMatchObject({ status: "completed", answer: "The plan is ready." });
    expect(outcome.usage?.total.outputTokens).toBe(10);
    expect(client.model).toBe("gpt-6-sol");
    const start = server.received.find((message) => message.method === "thread/start");
    expect(start?.params).toMatchObject({ cwd: "/work", ephemeral: true, approvalPolicy: "on-request", sandbox: "workspace-write" });
    expect(settleTurn(outcome, client.model, client.declinedRequests(), false)).toEqual({
      output: [{ type: "text", text: "The plan is ready." }],
      stopReason: "completed",
    });
  });

  it("keeps notifications that arrive before turn/start returns", async () => {
    const server = fakeServer();
    handshake(server);
    server.on("turn/start", (_params, id) => {
      server.notify("item/completed", agentMessage("early answer", "final_answer"));
      server.notify("turn/completed", completed("completed"));
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
    });
    const client = await connect(server);
    expect((await client.runTurn(["go"], {}, signal())).answer).toBe("early answer");
  });

  it("an abort interrupts the turn, also one Codex has not named yet", async () => {
    const server = fakeServer();
    handshake(server);
    const abort = new AbortController();
    const interrupted = new Promise((resolve) => server.on("turn/interrupt", resolve));
    server.on("turn/start", (_params, id) => {
      abort.abort(new Error("cancelled by the parent"));
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
    });
    const client = await connect(server);
    await expect(client.runTurn(["go"], {}, abort.signal)).rejects.toThrow("cancelled by the parent");
    expect(await interrupted).toEqual({ threadId: THREAD, turnId: TURN });
  });

  it("survives a broken pipe to a dying Codex", () => {
    const stdin = new PassThrough();
    const client = new CodexAppServer(new PassThrough(), stdin);
    // Without a listener, emitting it throws: in a host process that is the end of every agent.
    expect(() => stdin.emit("error", new Error("write EPIPE"))).not.toThrow();
    client.close();
  });

  it("reports Codex's own reason when the thread cannot start", async () => {
    const server = fakeServer();
    server.on("initialize", (_params, id) => server.reply(id, { userAgent: "codex", codexHome: "/tmp", platformFamily: "unix", platformOs: "macos" }));
    server.on("thread/start", (_params, id) => server.fail(id, "The 'gpt-9' model is not supported when using Codex with a ChatGPT account."));
    const client = new CodexAppServer(server.stdout, server.stdin);
    await client.initialize("0.1.0", signal());
    await expect(client.startThread({ cwd: "/work", ephemeral: true, model: "gpt-9", permissionMode: "never" }, signal())).rejects.toThrow("model is not supported");
  });

  it("a failed turn's diagnostic carries the message, the error code and the model", async () => {
    const server = fakeServer();
    handshake(server);
    server.on("turn/start", (_params, id) => {
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      server.notify("turn/completed", completed("failed", { message: "Usage limit reached", codexErrorInfo: "usageLimitExceeded", additionalDetails: null, misalignment: null }));
    });
    const client = await connect(server);
    const settled = settleTurn(await client.runTurn(["go"], {}, signal()), client.model, [], false);
    expect(settled.stopReason).toBe("error");
    expect(settled.diagnostic).toBe("Codex: Usage limit reached (code: usageLimitExceeded; model: gpt-6-sol)");
  });

  const turnError = (codexErrorInfo: unknown, message = "refused") => ({ message, codexErrorInfo, additionalDetails: null, misalignment: null }) as never;

  it("waits out a rate limit and goes on in the same thread, with nothing of the failed turn left over", async () => {
    const server = fakeServer();
    handshake(server);
    let turn = 0;
    server.on("turn/start", (_params, id) => {
      const turnId = `turn-${(turn += 1)}`;
      const done = (status: string, error: object | null) => ({ threadId: THREAD, turn: { id: turnId, status, error, items: [] } });
      // The second turn's answer comes before its turn/start returns: it must not be taken for the first one's.
      if (turn === 1) server.reply(id, { turn: { id: turnId, status: "inProgress", error: null, items: [] } });
      server.notify("item/completed", { ...agentMessage(turn === 1 ? "half done" : "all done", turn === 1 ? null : "final_answer"), turnId });
      server.notify("turn/completed", turn === 1 ? done("failed", turnError("rateLimitExceeded", "Too many requests")) : done("completed", null));
      if (turn > 1) server.reply(id, { turn: { id: turnId, status: "inProgress", error: null, items: [] } });
    });
    const client = await connect(server);
    const waits: [number, string][] = [];
    const outcome = await runPatiently((texts) => client.runTurn(texts, {}, signal()), ["build it"], { retries: 3, signal: signal(), onRetry: (attempt, _ms, error) => waits.push([attempt, error.message]), wait: async () => {} });
    expect(outcome).toMatchObject({ status: "completed", answer: "all done" });
    expect(waits).toEqual([[1, "Too many requests"]]);
    const turns = server.received.filter((message) => message.method === "turn/start").map((message) => message.params as { threadId: string; input: { text: string }[] });
    expect(turns.map((t) => t.threadId)).toEqual([THREAD, THREAD]);
    expect(turns[1]!.input[0]!.text).toContain("Continue where you stopped");
  });

  it("retries only what passes, a bounded number of times, and not after a cancel", async () => {
    for (const info of ["rateLimitExceeded", "serverOverloaded", { responseStreamDisconnected: { httpStatusCode: null } }, { responseTooManyFailedAttempts: { httpStatusCode: 429 } }]) expect(isTransient(turnError(info))).toBe(true);
    expect(isTransient(turnError("other", "HTTP 429: slow down"))).toBe(true);
    expect(isTransient(turnError("other", "stream disconnected before completion: Timed out waiting for available concurrency in the gateway."))).toBe(true);
    for (const info of ["usageLimitExceeded", "contextWindowExceeded", "unauthorized", "other", { httpConnectionFailed: { httpStatusCode: 401 } }]) expect(isTransient(turnError(info))).toBe(false);

    const failing = (info: unknown) => {
      let calls = 0;
      return { turn: async () => ((calls += 1), { status: "failed" as const, error: turnError(info) }), calls: () => calls };
    };
    const options = { retries: 2, signal: signal(), onRetry: () => {}, wait: async () => {} };
    const limited = failing("rateLimitExceeded");
    expect((await runPatiently(limited.turn, ["x"], options)).status).toBe("failed");
    expect(limited.calls()).toBe(3);
    const spent = failing("usageLimitExceeded");
    await runPatiently(spent.turn, ["x"], options);
    expect(spent.calls()).toBe(1);
    const cancelled = new AbortController();
    const stopped = failing("rateLimitExceeded");
    await runPatiently(stopped.turn, ["x"], { ...options, signal: cancelled.signal, wait: async () => cancelled.abort() });
    expect(stopped.calls()).toBe(1);
    expect([1, 2, 9].map((n) => retryDelayMs(n, () => 1))).toEqual([15_000, 30_000, 300_000]);
    expect(retryDelayMs(1, () => 0)).toBe(7_500);
  });

  it("declines requests that need a human and says so", async () => {
    const server = fakeServer();
    handshake(server);
    let answer: unknown;
    server.on("turn/start", (_params, id) => {
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      void server
        .ask("item/commandExecution/requestApproval", { threadId: THREAD, turnId: TURN, itemId: "i1", command: "rm -rf build", cwd: "/work" })
        .then((reply) => {
          answer = reply;
          server.notify("item/completed", agentMessage("Could not clean the build.", "final_answer"));
          server.notify("turn/completed", completed("completed"));
        });
    });
    const client = await connect(server);
    const settled = settleTurn(await client.runTurn(["clean"], {}, signal()), client.model, client.declinedRequests(), false);
    expect(answer).toEqual({ decision: "decline" });
    expect(settled.stopReason).toBe("completed");
    expect(settled.diagnostic).toContain("command: rm -rf build");
  });

  it("passes an output schema and returns the parsed object", async () => {
    const server = fakeServer();
    handshake(server);
    server.on("turn/start", (params, id) => {
      expect(params.outputSchema).toEqual({ type: "object" });
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      server.notify("item/completed", agentMessage('{"steps":3}', "final_answer"));
      server.notify("turn/completed", completed("completed"));
    });
    const client = await connect(server);
    const outcome = await client.runTurn(["plan"], { outputSchema: { type: "object" } }, signal());
    expect(settleTurn(outcome, client.model, [], true)).toMatchObject({ structured: { steps: 3 }, stopReason: "completed" });
    expect(settleTurn({ status: "completed", answer: "not json" }, undefined, [], true).stopReason).toBe("error");
  });

  it("logs every command Codex ran and every file it changed", async () => {
    const server = fakeServer();
    handshake(server);
    server.on("turn/start", (_params, id) => {
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      server.notify("item/completed", {
        threadId: THREAD,
        turnId: TURN,
        completedAtMs: 0,
        item: { type: "commandExecution", id: "c1", command: "python -c 'import rdkit'", cwd: "/work", status: "failed", exitCode: 1, commandActions: [], aggregatedOutput: null, durationMs: 5, pluginId: null, scriptPath: null, processId: null, source: "agent" },
      });
      server.notify("item/completed", {
        threadId: THREAD,
        turnId: TURN,
        completedAtMs: 0,
        item: { type: "fileChange", id: "f1", status: "completed", changes: [{ path: "/work/plan.md", kind: { type: "add" }, diff: "" }] },
      });
      server.notify("item/completed", agentMessage("done", "final_answer"));
      server.notify("turn/completed", completed("completed"));
    });
    const client = await connect(server);
    await client.runTurn(["go"], {}, signal());
    expect(client.activityLog()).toEqual([
      { kind: "command", command: "python -c 'import rdkit'", cwd: "/work", status: "failed", exitCode: 1 },
      { kind: "file", path: "/work/plan.md", change: "add", status: "completed" },
    ]);
  });
});

describe("@tack/codex, what whoever starts an agent asks for", () => {
  /** One run against the scripted server; `threads` are the ones it can open again. */
  async function run(order: AgentOrder | undefined, { threads = [] as string[], model = "gpt-a", effort = "low", last = usage.total, ...more }: { threads?: string[]; last?: typeof usage.total; model?: string; effort?: string; instructions?: string; readOnly?: true } = {}) {
    const server = fakeServer();
    handshake(server, model);
    server.on("thread/start", (params, id) => server.reply(id, { thread: { id: THREAD, ephemeral: params.ephemeral }, model }));
    server.on("thread/resume", ({ threadId }, id) => (threads.includes(String(threadId)) ? server.reply(id, { thread: { id: THREAD, ephemeral: false }, model }) : server.fail(id, "no rollout found")));
    server.on("model/list", (_params, id) => server.reply(id, { data: [{ id: model, model, supportedReasoningEfforts: ["low", "high"].map((reasoningEffort) => ({ reasoningEffort })) }] }));
    server.on("hooks/list", (_params, id) => server.reply(id, { data: [] }));
    server.on("turn/start", (_params, id) => {
      server.reply(id, { turn: { id: TURN, status: "inProgress", error: null, items: [] } });
      server.notify("thread/tokenUsage/updated", { threadId: THREAD, turnId: TURN, tokenUsage: { ...usage, last, modelContextWindow: null } });
      server.notify("item/completed", { threadId: THREAD, turnId: TURN, completedAtMs: 0, item: { type: "commandExecution", id: "c1", command: "git show", status: "completed", exitCode: 0 } });
      server.notify("item/completed", agentMessage("done", "final_answer"));
      server.notify("turn/completed", completed("completed"));
    });
    const never = new Promise<never>(() => {});
    const unmet: string[] = [];
    const started = await startCodexRun(
      { prompt: [{ type: "text", text: "the task" }], signal: signal(), cwd: "/work", parent: {} } as never,
      {
        cwd: "/work", ephemeral: false, effort, permissionMode: "never", env: {}, disposeGraceMs: 1, retries: 0, ...more, report: () => {}, onUnmet: (what) => unmet.push(what), ...(order && { order }),
        spawn: () => ({ stdout: server.stdout, stdin: server.stdin, stderr: null, done: never, terminate() {}, waitForExit: async () => {} }) as never,
      },
    );
    expect((await started.result).stopReason).toBe("completed");
    const turn = server.received.find((message) => message.method === "turn/start")!.params as { effort?: string; input: { text: string }[] };
    return { said: turn.input[0]!.text, effort: turn.effort, unmet, methods: server.received.map(({ method }) => method), thread: server.received.find(({ method }) => method === "thread/start")?.params, resumed: server.received.find(({ method }) => method === "thread/resume")?.params };
  }

  it("goes on in the conversation it is given, and starts anew where that does not open", async () => {
    const heard: unknown[] = [];
    const order: AgentOrder = { resume: { conversation: "old", say: "go on" }, started: (thread) => heard.push(thread), spent: (tokens) => heard.push(tokens) };
    const again = await run(order, { threads: ["old"] });
    expect(again.said).toBe("go on");
    expect(again.methods).not.toContain("thread/start");
    expect(heard).toEqual([THREAD, { input: 20, cached: 5, output: 10 }]);
    const anew = await run(order);
    expect(anew.said).toBe("the task");
    expect(anew.unmet).toEqual([expect.stringMatching(/old.*no rollout found.*a new agent takes over/)]);
  });

  it("applies the ordered worktree to resume and fallback, and restores the project on the next turn", async () => {
    const resume = { conversation: "chief", say: "edit" };
    const cwd = tmpdir();
    expect((await run({ cwd, resume }, { threads: ["chief"] })).resumed).toMatchObject({ cwd });
    expect((await run({ cwd, resume })).thread).toMatchObject({ cwd });
    expect((await run({ resume }, { threads: ["chief"] })).resumed).toMatchObject({ cwd: "/work" });
  });

  it("counts what a conversation used once: after a step that ended only what follows, after one that was cut off all of it", async () => {
    const last = { ...usage.total, inputTokens: 8, cachedInputTokens: 2, outputTokens: 3 };
    const spent = async (more: { counted?: true }, threads = ["old"]) => {
      let tokens: unknown;
      await run({ resume: { conversation: "old", say: "go on", ...more }, spent: (its) => (tokens = its) }, { threads, last: threads.length > 0 ? last : usage.total });
      return tokens;
    };
    expect(await spent({ counted: true })).toEqual({ input: 8, cached: 2, output: 3 });
    expect(await spent({})).toEqual({ input: 20, cached: 5, output: 10 });
    // It did not open: the agent is new, and all it used is its own.
    expect(await spent({ counted: true }, [])).toEqual({ input: 20, cached: 5, output: 10 });
  });

  it("is who the row says and may only read where that is asked, also in a conversation that goes on", async () => {
    const reader = { developerInstructions: "You are Rein.", sandbox: "read-only", approvalPolicy: "never" };
    const { thread, resumed } = await run({ resume: { conversation: "gone", say: "go on" } }, { instructions: "You are Rein.", readOnly: true });
    expect(resumed).toMatchObject(reader);
    expect(thread).toMatchObject(reader);
    const plain = (await run(undefined)).thread;
    expect(plain).not.toHaveProperty("developerInstructions");
    expect(plain?.sandbox).not.toBe("read-only");
    expect(parseConfig({}).readOnly).toBe(false);
    expect(parseConfig({ readOnly: true }).readOnly).toBe(true);
  });

  it("holds a reader to the sandbox unless who starts it says that its instructions do", () => {
    for (const row of [{ readOnly: false }, { readOnly: true }]) {
      expect(sandboxed(row, { readOnly: true })).toBe(true);
      expect(sandboxed(row, { readOnly: "unsandboxed" })).toBe(false);
      expect(sandboxed(row, { effort: "high" })).toBe(row.readOnly);
      expect(sandboxed(row, undefined)).toBe(row.readOnly);
    }
  });

  it("says that it is at work: its commands, its words and any other sign", async () => {
    const events: unknown[] = [];
    await run({ heard: (event) => events.push(event) });
    expect(events).toContainEqual({ type: "alive" });
    expect(events.filter((event) => (event as { type: string }).type !== "alive")).toEqual([{ type: "command", text: "git show" }, { type: "message", text: "done" }]);
  });

  it("thinks as hard as asked where the model can, else as configured, and says so once", async () => {
    expect((await run({ effort: "high" })).effort).toBe("high");
    const [first, second] = [await run({ effort: "max" }, { model: "gpt-b" }), await run({ effort: "max" }, { model: "gpt-b" })];
    expect([first.effort, second.effort]).toEqual(["low", "low"]);
    expect([first.unmet.length, second.unmet.length]).toEqual([1, 0]);
    const plain = await run(undefined);
    expect(plain.effort).toBe("low");
    expect(plain.methods).not.toContain("model/list");
  });
});

describe("@tack/codex hook trust", () => {
  it("names enabled hooks Codex will skip as untrusted", async () => {
    const server = fakeServer();
    handshake(server);
    const hook = (key: string, trustStatus: string, enabled = true) => ({ key, trustStatus, enabled, eventName: "preToolUse", handlerType: "command", command: "x" });
    server.on("hooks/list", (params, id) => {
      expect(params.threadId).toBe(THREAD);
      server.reply(id, {
        data: [
          {
            cwd: "/work",
            warnings: [],
            errors: [],
            hooks: [hook("molcrafts@molcrafts:hooks/codex.json:pre_tool_use:0:0", "untrusted"), hook("a:stop:0:0", "trusted"), hook("b:stop:0:0", "modified"), hook("c:stop:0:0", "untrusted", false)],
          },
        ],
      });
    });
    const client = await connect(server);
    expect(await client.untrustedHooks(signal())).toEqual(["molcrafts@molcrafts:hooks/codex.json:pre_tool_use:0:0 (untrusted)", "b:stop:0:0 (modified)"]);
  });
});

describe("@tack/codex record location", () => {
  const root = mkdtempSync(join(tmpdir(), "codex-record-"));
  const workspace = join(root, "lab");
  const run = join(workspace, "projects", "p", "experiments", "e");
  mkdirSync(run, { recursive: true });
  writeFileSync(join(workspace, "index.md"), "---\ntype: workspace.root\nname: Lab\n---\n");
  writeFileSync(join(workspace, "projects", "p", "index.md"), "---\ntype: workspace.project\n---\n");

  it("follows the molab workspace the run belongs to, else Codex's own store; a configured directory wins", () => {
    expect(recordTarget(run, undefined)).toEqual({ kind: "directory", dir: join(workspace, ".molab", "agents", "codex") });
    expect(recordTarget(root, undefined)).toEqual({ kind: "codex" });
    expect(recordTarget(run, "/var/log/codex")).toEqual({ kind: "directory", dir: "/var/log/codex" });
  });
});
