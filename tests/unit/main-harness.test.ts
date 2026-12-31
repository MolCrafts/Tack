/**
 * @tack/main without an engine: what a step sends, how a native turn becomes
 * DSH stream chunks, how DSH sessions bind to native ones (reuse, resume after
 * a restart, a switched engine), and which DSH tools the bridge serves.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Harness, HarnessEvent, Session, SessionSpec, Turn } from "../../packages/harness/src/index.ts";
import { MainAdapter, activityLine, runTurn } from "../../packages/main/src/adapter.ts";
import { knownAfter, pendingInput, transcript } from "../../packages/main/src/conversation.ts";
import { apply } from "../../packages/main/src/index.ts";
import { HarnessSessions } from "../../packages/main/src/sessions.ts";
import { dshTools, type ToolRuntime } from "../../packages/main/src/tools.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as never;
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as never;

/** A native session that plays a scripted turn. */
function fakeSession(id: string, script: (emit: (event: HarnessEvent) => void) => Turn): Session & { sent: string[]; closed: boolean } {
  const listeners = new Set<(event: HarnessEvent) => void>();
  const session = {
    id,
    harness: "fake",
    sent: [] as string[],
    closed: false,
    send: async (message: string, signal?: AbortSignal) => {
      if (signal?.aborted) return { status: "interrupted" as const };
      session.sent.push(message);
      await Promise.resolve();
      const turn = script((event) => listeners.forEach((listener) => listener(event)));
      return turn;
    },
    interrupt: async () => {},
    status: () => (session.closed ? "closed" : "idle") as never,
    on: (listener: (event: HarnessEvent) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    close: async () => void (session.closed = true),
  };
  return session;
}

function fakeHarness(id: string) {
  const sessions: ReturnType<typeof fakeSession>[] = [];
  const started: SessionSpec[] = [];
  const resumed: string[] = [];
  let count = 0;
  const harness: Harness = {
    id,
    start: async (spec) => {
      started.push(spec);
      count += 1;
      const session = fakeSession(`${id}-${count}`, () => ({ status: "completed", answer: "ok" }));
      sessions.push(session);
      return session;
    },
    resume: async (sessionId) => {
      resumed.push(sessionId);
      return fakeSession(sessionId, () => ({ status: "completed", answer: "ok" }));
    },
    headless: () => {
      throw new Error("unused");
    },
  };
  return { harness, sessions, started, resumed };
}

describe("main harness", () => {
  it("sends only the user's text since the last answer, and hands a joining engine the conversation so far", () => {
    const messages = [{ role: "system", content: [{ type: "text", text: "sys" }] } as never, user("hi"), assistant("hello"), user("do X"), user("and Y")];
    expect(pendingInput(messages)).toBe("do X\n\nand Y");
    expect(transcript(messages)).toBe("User: hi\n\nAssistant: hello");
    expect(activityLine({ type: "tool.before", sessionId: "s", tool: "shell", callId: "c", arguments: { command: ["bash", "-lc", "ls"] }, source: "native" })).toBe("▸ shell: bash -lc ls\n");
  });

  it("streams native activity as reasoning and the final message as text", async () => {
    const session = fakeSession("t", (emit) => {
      emit({ type: "message", sessionId: "t", text: "Looking." });
      emit({ type: "tool.before", sessionId: "t", tool: "shell", callId: "1", arguments: { command: "ls" }, source: "native" });
      emit({ type: "message", sessionId: "t", text: "Done: 3 files." });
      return { status: "completed", answer: "Done: 3 files.", usage: { inputTokens: 100, cachedInputTokens: 40, outputTokens: 5 } };
    });
    const chunks = [];
    for await (const chunk of runTurn(session, "list")) chunks.push(chunk as Record<string, unknown>);
    const reasoning = chunks.find((chunk) => chunk.type === "block-end" && (chunk.block as { type: string }).type === "reasoning") as { block: { text: string } };
    expect(reasoning.block.text).toBe("Looking.\n\n▸ shell: ls\n");
    expect(chunks.filter((chunk) => chunk.type === "text-delta").map((chunk) => chunk.text)).toEqual(["Done: 3 files."]);
    expect(chunks.find((chunk) => chunk.type === "usage")).toEqual({ type: "usage", usage: { inputTokens: 60, outputTokens: 5, cacheReadTokens: 40 } });
    expect(chunks.at(-1)).toEqual({ type: "finish", reason: { kind: "stop" } });
    const failed = [];
    for await (const chunk of runTurn(fakeSession("f", () => ({ status: "failed", error: "model refused" })), "x")) failed.push(chunk);
    expect(failed.at(-1)).toEqual({ type: "finish", reason: { kind: "error", failure: { message: "model refused", code: "HARNESS_FAILED" } } });
  });

  it("reuses the live native session, resumes it after a restart, and starts afresh on another engine", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "tack-main-"));
    dirs.push(stateDir);
    const codex = fakeHarness("codex");
    const claude = fakeHarness("claude");
    const deps = { stateDir, harnesses: { codex: codex.harness, "claude-code": claude.harness }, permissions: async () => "workspace-write" as const, cwd: () => "/w" };
    const first = new HarnessSessions(deps);
    const a = await first.bind({ dshSessionId: "s1", engine: "codex", instructions: "sys" });
    expect(a.fresh).toBe(true);
    expect(codex.started[0]).toMatchObject({ cwd: "/w", instructions: "sys", permissions: "workspace-write" });
    await first.delivered(a, knownAfter([user("hi")], "sys"));
    const again = await first.bind({ dshSessionId: "s1", engine: "codex", instructions: "sys" });
    expect([again.fresh, again.session.id, codex.started.length]).toEqual([false, "codex-1", 1]);

    const restarted = new HarnessSessions(deps);
    const resumed = await restarted.bind({ dshSessionId: "s1", engine: "codex", model: "gpt-6.2-astra", instructions: "sys" });
    expect([resumed.fresh, codex.resumed]).toEqual([false, ["codex-1"]]);

    const switched = await restarted.bind({ dshSessionId: "s1", engine: "claude-code", instructions: "sys" });
    expect([switched.fresh, claude.started.length]).toEqual([true, 1]);

    const oneOff = await restarted.bind({ engine: "codex", instructions: "" });
    expect(oneOff.ephemeral).toBe(true);
    expect(codex.started.map(({ ephemeral }) => ephemeral)).toEqual([false, true]);
    // The conversation is in the engine's own store: only the binding is written here.
    expect(readdirSync(stateDir)).toEqual(["sessions.json"]);
    await restarted.close();
  });

  /** Call the bridge's one tool the way the engine does. */
  async function callTool(url: string): Promise<void> {
    const client = new Client({ name: "engine", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(url)));
    await client.callTool({ name: "t", arguments: {} });
    await client.close();
  }

  it("hears the bridge's tool calls on every step, and gives up engine and bridge, not the binding, when the DSH session ends", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "tack-main-"));
    dirs.push(stateDir);
    const codex = fakeHarness("codex");
    const tools = () => [{ name: "t", description: "", parameters: { type: "object", properties: {} }, execute: () => "done" }];
    const sessions = new HarnessSessions({ stateDir, harnesses: { codex: codex.harness, "claude-code": codex.harness }, permissions: async () => "full", cwd: () => "/w", tools });
    const request = { dshSessionId: "s1", engine: "codex" as const, instructions: "" };
    for (const step of [1, 2]) {
      const bound = await sessions.bind(request);
      await sessions.delivered(bound, knownAfter([user("hi")], ""));
      const heard: string[] = [];
      const off = bound.session.on((event) => heard.push(event.type));
      await callTool(codex.started[0]!.toolsUrl!);
      off();
      expect([step, heard]).toEqual([step, ["tool.before", "tool.after"]]);
    }

    // The next step waits until the old engine is gone: two must never hold one native session.
    const order: string[] = [];
    codex.sessions[0]!.close = async () => {
      await new Promise((resolve) => setTimeout(resolve, 50));
      order.push("closed");
    };
    const [, again] = await Promise.all([sessions.end("s1"), sessions.bind(request).then((bound) => (order.push("bound"), bound))]);
    expect(order).toEqual(["closed", "bound"]);
    expect([again.fresh, codex.resumed]).toEqual([false, ["codex-1"]]);
    await expect(callTool(codex.started[0]!.toolsUrl!)).rejects.toThrow();
    await sessions.end("never seen");
    await sessions.close();
  });

  it("ends a session's engine when DSH disposes its agent", () => {
    const listeners = new Map<string, (event: never) => void>();
    const stateDir = mkdtempSync(join(tmpdir(), "tack-main-"));
    dirs.push(stateDir);
    apply({ llm: { registerAdapter: () => () => {} }, tools: {}, agents: { get: () => undefined }, get: () => undefined, on: (event: string, listener: (event: never) => void) => void listeners.set(event, listener) } as never, { stateDir });
    expect(() => listeners.get("agent/disposed")!({ agent: { session: { id: "s1" } } } as never)).not.toThrow();
  });

  it("sends nothing when the user stops before the engine is open", async () => {
    const stateDir = mkdtempSync(join(tmpdir(), "tack-main-"));
    dirs.push(stateDir);
    const codex = fakeHarness("codex");
    const abort = new AbortController();
    const start = codex.harness.start;
    codex.harness.start = async (spec) => {
      abort.abort(); // Stop pressed while the engine starts
      return start(spec);
    };
    const sessions = new HarnessSessions({ stateDir, harnesses: { codex: codex.harness, "claude-code": codex.harness }, permissions: async () => "full", cwd: () => "/w" });
    const adapter = new MainAdapter({ sessions, models: async () => [] });
    const step = async (sessionId: string) => {
      const chunks: unknown[] = [];
      for await (const chunk of adapter.stream({ provider: "codex", model: "default", messages: [user("hi")], sessionId, signal: abort.signal } as never)) chunks.push(chunk);
      return chunks;
    };
    const stopped = [{ type: "finish", reason: { kind: "aborted", failure: { message: "interrupted", code: "ABORTED" } } }];
    expect(await step("s1")).toEqual(stopped);
    expect(codex.sessions.map((session) => session.sent)).toEqual([[]]);
    // Stopped before that: no engine is started at all.
    expect(await step("s2")).toEqual(stopped);
    expect(codex.started).toHaveLength(1);
    await sessions.close();
  });

  it("serves DSH's tools except the ones the engines own, and runs them as the session's agent", async () => {
    const calls: unknown[] = [];
    const runtime: ToolRuntime = {
      schemas: () => [
        { name: "bash", description: "", parameters: {} },
        { name: "ask_user_question", description: "Ask", parameters: { type: "object" } },
      ],
      execute: async (input) => {
        calls.push(input);
        return { isError: false, content: [{ type: "text", text: "answered" }] };
      },
    };
    const tools = dshTools(runtime, { id: "agent-1" });
    expect(tools.map((tool) => tool.name)).toEqual(["ask_user_question"]);
    expect(await tools[0]!.execute({ q: 1 } as never, { signal: new AbortController().signal, sessionId: "s" })).toBe("answered");
    expect(calls[0]).toMatchObject({ name: "ask_user_question", arguments: { q: 1 }, agent: { id: "agent-1" } });
  });
});
