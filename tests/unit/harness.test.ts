/**
 * `@tack/harness` without keys or network: the host loads a DSH tool plugin
 * through cordis, the MCP bridge serves it, the Codex harness speaks the
 * app-server protocol to a scripted server, headless descriptions never involve
 * Tack (spec Q5), and records keep Harbor's agent-logs layout.
 */
import { describe, expect, it } from "@rstest/core";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { startBridge } from "../../packages/harness/src/bridge.js";
import { ClaudeCodeHarness } from "../../packages/harness/src/claude/harness.js";
import { BRIDGE_TOOL_TIMEOUT_SEC, CodexHarness, codexInstructions, threadSettings } from "../../packages/harness/src/codex/harness.js";
import { Host, type PluginModule } from "../../packages/harness/src/host.js";
import { claudeProjectSlug, copyClaudeSession, copyCodexRollouts } from "../../packages/harness/src/record.js";
import { CODEX_PROVIDER_ID, CODEX_TOKEN_ENV, claudeAccountEnv, codexProviderArgs } from "../../packages/harness/src/account.js";
import { isQuotaError, isQuotaTurn } from "../../packages/harness/src/quota.js";
import type { HarnessEvent, HeadlessSpec, SessionSpec, ToolDefinition } from "../../packages/harness/src/types.js";

const echo = (await import(join(import.meta.dirname, "..", "..", "examples", "plugin-echo", "index.js"))) as PluginModule;

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

describe("host", () => {
  it("loads a DSH tool plugin unchanged and collects instructions and roles", async () => {
    const host = new Host([]);
    await host.plugin(echo);
    await host.plugin((ctx: { instructions: { add(text: string): void }; roles: { add(role: object): void } }) => {
      ctx.instructions.add("Be brief.");
      ctx.roles.add({ name: "answerer", description: "Answers design questions.", instructions: "Answer from the materials." });
    });
    expect(host.tools().map((tool) => tool.name)).toEqual(["tack_echo"]);
    expect(await host.tools()[0]!.execute({ text: "hi" } as never, { signal: new AbortController().signal, sessionId: "s" })).toEqual({ text: "hi" });
    expect(host.instructions()).toBe("Be brief.");
    expect(host.roles().map((role) => role.name)).toEqual(["answerer"]);
    expect(() => host.harness("nope")).toThrow(/no harness "nope"/);
  });
});

describe("tool bridge", () => {
  it("serves registered tools over MCP with their schema, rendered text and events", async () => {
    const tools: ToolDefinition[] = [];
    const host = new Host([]);
    await host.plugin(echo);
    tools.push(...host.tools());
    tools.push({ name: "boom", description: "Fails.", parameters: { type: "object", properties: {} }, execute: () => { throw new Error("it broke"); } });
    const bridge = await startBridge(() => tools);
    const events: HarnessEvent[] = [];
    bridge.bind("session-1", (event) => events.push(event));
    const client = new Client({ name: "test", version: "1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(bridge.url)));
    try {
      const listed = await client.listTools();
      expect(listed.tools.map((tool) => tool.name)).toEqual(["tack_echo", "boom"]);
      expect(listed.tools[0]!.inputSchema).toMatchObject({ type: "object", required: ["text"] });
      const result = await client.callTool({ name: "tack_echo", arguments: { text: "token-42" } });
      expect(result.content).toEqual([{ type: "text", text: "token-42" }]);
      const failed = await client.callTool({ name: "boom", arguments: {} });
      expect(failed.isError).toBe(true);
      expect(failed.content).toEqual([{ type: "text", text: "it broke" }]);
      expect(events.map((event) => `${event.type}:${"tool" in event ? event.tool : ""}:${"ok" in event ? event.ok : ""}`)).toEqual([
        "tool.before:tack_echo:", "tool.after:tack_echo:true", "tool.before:boom:", "tool.after:boom:false",
      ]);
      expect(events.every((event) => event.sessionId === "session-1")).toBe(true);
    } finally {
      await client.close();
      await bridge.close();
    }
    const wrong = await fetch(bridge.url.replace(/\/mcp\/.*/, "/mcp/guess")).catch(() => undefined);
    expect(wrong === undefined || wrong.status === 404).toBe(true);
  });
});

/**
 * A scripted `codex app-server`: logs every request and answers a turn with the text it was sent. Some texts
 * change what it does: "hold" runs until interrupted, "slow" does too and takes a while to give the turn its id,
 * "deaf" is answered, then the server closes its input and exits a little later.
 * FAKE_STUBBORN: it ignores the end of its input and SIGTERM. FAKE_ROLLOUT: it finishes that file while stopping.
 */
function fakeCodex(dir: string): { binary: string; log: string; requests(): { method?: string; params?: Record<string, unknown> }[] } {
  const log = join(dir, "requests.jsonl");
  const binary = join(dir, "codex");
  writeFileSync(binary, `#!/usr/bin/env node
const fs = require("node:fs");
const readline = require("node:readline");
const log = ${JSON.stringify(log)};
const send = (m) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\\n");
const { FAKE_STUBBORN, FAKE_ROLLOUT } = process.env;
fs.writeFileSync(${JSON.stringify(join(dir, "pid"))}, String(process.pid));
if (FAKE_STUBBORN) {
  process.on("SIGTERM", () => {});
  setInterval(() => {}, 1000);
}
let stopping = false;
const stop = () => {
  if (stopping || FAKE_STUBBORN) return;
  stopping = true;
  setTimeout(() => {
    if (FAKE_ROLLOUT) fs.appendFileSync(FAKE_ROLLOUT, "last line\\n");
    process.exit(0);
  }, FAKE_ROLLOUT ? 200 : 0);
};
if (!FAKE_STUBBORN) process.on("SIGTERM", stop);
let turn = 0;
let total = 0;
const usage = (threadId, turnId, input) => {
  total += input;
  const count = (n) => ({ inputTokens: n, cachedInputTokens: n / 2, outputTokens: n / 10 });
  send({ method: "thread/tokenUsage/updated", params: { threadId, turnId, tokenUsage: { total: count(total), last: count(input) } } });
};
readline.createInterface({ input: process.stdin }).on("close", stop).on("line", (line) => {
  const m = JSON.parse(line);
  fs.appendFileSync(log, line + "\\n");
  if (m.id === undefined) return;
  const thread = { id: "thread-1", path: "/x/rollout.jsonl" };
  if (m.method === "initialize") return send({ id: m.id, result: { userAgent: "fake" } });
  if (m.method === "thread/resume" && m.params.threadId !== "quiet") usage(m.params.threadId, "turn-of-before", 1000);
  else if (m.method === "thread/resume") total = 1000;
  if (m.method === "thread/start" || m.method === "thread/resume") return send({ id: m.id, result: { thread: { ...thread, id: m.params.threadId ?? thread.id } } });
  if (m.method === "turn/interrupt") {
    send({ id: m.id, result: {} });
    return send({ method: "turn/completed", params: { threadId: m.params.threadId, turn: { id: m.params.turnId, status: "interrupted", error: null } } });
  }
  if (m.method === "turn/start") {
    const id = "turn-" + (++turn);
    const started = () => send({ id: m.id, result: { turn: { id } } });
    const threadId = m.params.threadId;
    const text = m.params.input[0].text;
    if (text === "slow") return setTimeout(started, 300);
    started();
    if (text === "hold") return;
    send({ method: "item/started", params: { threadId, turnId: id, item: { type: "commandExecution", id: "c1", command: "ls" } } });
    send({ method: "item/completed", params: { threadId, turnId: id, item: { type: "commandExecution", id: "c1", command: "ls", exitCode: 0 } } });
    send({ method: "item/completed", params: { threadId, turnId: id, item: { type: "collabAgentToolCall", id: "a1", tool: "spawnAgent", receiverThreadIds: ["child-1"] } } });
    send({ method: "item/completed", params: { threadId, turnId: id, item: { type: "agentMessage", id: "m1", text: "you said: " + text.replace("<LS>", String.fromCharCode(0x2028)), phase: "final_answer" } } });
    // Two requests to the model in one turn.
    usage(threadId, id, 10);
    usage(threadId, id, 20);
    if (text === "limit") return send({ method: "turn/completed", params: { threadId, turn: { id, status: "failed", error: { message: "Too many requests", codexErrorInfo: "rateLimitExceeded" } } } });
    send({ method: "turn/completed", params: { threadId, turn: { id, status: "completed", error: null } } });
    if (text === "deaf") {
      process.stdin.destroy();
      setTimeout(() => process.exit(3), 400);
    }
    return;
  }
  send({ id: m.id, result: {} });
});
`);
  chmodSync(binary, 0o755);
  return { binary, log, requests: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as { method?: string; params?: Record<string, unknown> }) };
}

function spec(dir: string): SessionSpec {
  return {
    cwd: dir,
    model: "m-1",
    instructions: "Plugin instructions.",
    toolsUrl: "http://127.0.0.1:9/mcp/x",
    permissions: "full",
    roles: [{ name: "answerer", description: "Answers questions.", instructions: "Answer briefly." }],
    record: join(dir, "record"),
    env: { CODEX_HOME: join(dir, "codex-home") },
  };
}

describe("codex harness", () => {
  it("opens a persisted thread with the plugins' MCP server, instructions and roles, and runs queued turns", async () => {
    const dir = temp("tack-harness-codex-");
    const fake = fakeCodex(dir);
    const harness = new CodexHarness({ binary: fake.binary });
    const session = await harness.start(spec(dir));
    const events: HarnessEvent[] = [];
    session.on((event) => events.push(event));
    expect(session.id).toBe("thread-1");
    const [first, second] = await Promise.all([session.send("one"), session.send("two")]);
    expect(first).toMatchObject({ status: "completed", answer: "you said: one", usage: { inputTokens: 30, cachedInputTokens: 15, outputTokens: 3 } });
    expect(second.answer).toBe("you said: two");
    const requests = fake.requests();
    const start = requests.find((request) => request.method === "thread/start")!.params!;
    expect(start).toMatchObject({ cwd: dir, model: "m-1", approvalPolicy: "never", sandbox: "danger-full-access", ephemeral: false, config: { mcp_servers: { tack: { url: "http://127.0.0.1:9/mcp/x" } } } });
    expect(start.developerInstructions).toContain("Plugin instructions.");
    expect(start.developerInstructions).toContain("### answerer");
    expect(requests.filter((request) => request.method === "turn/start").map((request) => (request.params!.input as { text: string }[])[0]!.text)).toEqual(["one", "two"]);
    expect(events.filter((event) => event.type === "turn.end")).toHaveLength(2);
    expect(events.some((event) => event.type === "tool.after" && event.tool === "shell" && event.source === "native" && event.ok)).toBe(true);
    expect(events.some((event) => event.type === "subagent.start" && event.agentId === "child-1")).toBe(true);
    // The record keeps the rollouts of this thread and the thread it spawned, at Harbor's paths.
    const sessions = join(dir, "codex-home", "sessions", "2026", "11", "22");
    mkdirSync(sessions, { recursive: true });
    for (const id of ["thread-1", "child-1", "other"]) writeFileSync(join(sessions, `rollout-2026-11-22T10-00-00-${id}.jsonl`), "{}\n");
    await session.close();
    const kept = join(dir, "record", "sessions", "2026", "11", "22");
    expect(existsSync(join(kept, "rollout-2026-11-22T10-00-00-thread-1.jsonl"))).toBe(true);
    expect(existsSync(join(kept, "rollout-2026-11-22T10-00-00-child-1.jsonl"))).toBe(true);
    expect(existsSync(join(kept, "rollout-2026-11-22T10-00-00-other.jsonl"))).toBe(false);
    expect(JSON.parse(readFileSync(join(dir, "record", "session.json"), "utf8"))).toMatchObject({ harness: "codex", session_id: "thread-1" });
  });

  it("resumes a thread by id", async () => {
    const dir = temp("tack-harness-codex-");
    const fake = fakeCodex(dir);
    const session = await new CodexHarness({ binary: fake.binary }).resume("thread-9", spec(dir));
    expect(session.id).toBe("thread-9");
    const resume = fake.requests().find((request) => request.method === "thread/resume");
    expect(resume?.params).toMatchObject({ threadId: "thread-9", approvalPolicy: "never" });
    await session.close();
  });

  it("counts what each turn used, not the thread's running total, also after a resume", async () => {
    const dir = temp("tack-harness-codex-");
    const harness = new CodexHarness({ binary: fakeCodex(dir).binary });
    const usage = { inputTokens: 30, cachedInputTokens: 15, outputTokens: 3 };
    const session = await harness.start(spec(dir));
    expect((await session.send("one")).usage).toEqual(usage);
    expect((await session.send("two")).usage).toEqual(usage);
    await session.close();
    // Codex may report the thread's earlier usage when it resumes, or say nothing of it.
    for (const thread of ["thread-1", "quiet"]) {
      const resumed = await harness.resume(thread, spec(dir));
      expect([thread, (await resumed.send("three")).usage]).toEqual([thread, usage]);
      expect([thread, (await resumed.send("four")).usage]).toEqual([thread, usage]);
      await resumed.close();
    }
  });

  it("an abort stops the turn whenever it comes: queued, before Codex named the turn, or running", async () => {
    const dir = temp("tack-harness-codex-");
    const fake = fakeCodex(dir);
    const session = await new CodexHarness({ binary: fake.binary }).start(spec(dir));
    for (const text of ["slow", "hold"]) {
      const abort = new AbortController();
      const turn = session.send(text, abort.signal);
      const skipped = session.send("never sent", abort.signal);
      setTimeout(() => abort.abort(), text === "slow" ? 50 : 200);
      expect([text, (await turn).status, (await skipped).status]).toEqual([text, "interrupted", "interrupted"]);
    }
    expect((await session.send("after")).answer).toBe("you said: after");
    expect(fake.requests().filter((request) => request.method === "turn/start").map((request) => (request.params!.input as { text: string }[])[0]!.text)).toEqual(["slow", "hold", "after"]);
    await session.close();
  });

  it("survives a server that stops reading, and says how it exited", async () => {
    const dir = temp("tack-harness-codex-");
    const session = await new CodexHarness({ binary: fakeCodex(dir).binary }).start(spec(dir));
    expect((await session.send("deaf")).status).toBe("completed");
    await new Promise((resolve) => setTimeout(resolve, 100));
    // The write fails with EPIPE; unhandled it would end the host process.
    expect(await session.send("anyone there?")).toMatchObject({ status: "failed", error: "codex app-server exited (code 3)" });
    expect(session.status()).toBe("failed");
    await session.close();
  });

  it("keeps an answer whole that contains a Unicode line separator, and Codex's error code", async () => {
    const dir = temp("tack-harness-codex-");
    const session = await new CodexHarness({ binary: fakeCodex(dir).binary }).start(spec(dir));
    expect((await session.send("a<LS>b")).answer).toBe("you said: a\u2028b");
    expect(await session.send("limit")).toMatchObject({ status: "failed", error: "Too many requests", errorCode: "rateLimitExceeded" });
    await session.close();
  });

  it("copies the transcript only once Codex has finished it, and kills a server that will not stop", async () => {
    const dir = temp("tack-harness-codex-");
    const day = join("sessions", "2026", "11", "22");
    const rollout = join(day, "rollout-2026-11-22T10-00-00-thread-1.jsonl");
    mkdirSync(join(dir, "codex-home", day), { recursive: true });
    writeFileSync(join(dir, "codex-home", rollout), "{}\n");
    const harness = new CodexHarness({ binary: fakeCodex(dir).binary });
    const env = spec(dir).env!;
    const session = await harness.start({ ...spec(dir), env: { ...env, FAKE_ROLLOUT: join(dir, "codex-home", rollout) } });
    await session.close();
    expect(readFileSync(join(dir, "record", rollout), "utf8")).toBe("{}\nlast line\n");

    const stubborn = await harness.start({ ...spec(dir), env: { ...env, FAKE_STUBBORN: "1" } });
    const pid = Number(readFileSync(join(dir, "pid"), "utf8"));
    expect(() => process.kill(pid, 0)).not.toThrow();
    await stubborn.close({ force: true });
    expect(() => process.kill(pid, 0)).toThrow(/ESRCH/);
  });

  it("reports a CLI that cannot start", async () => {
    await expect(new CodexHarness({ binary: join(tmpdir(), "no-such-codex") }).start(spec(temp("tack-harness-codex-")))).rejects.toThrow(/could not open a session/);
  });

  it("leaves instructions alone when there are no roles", () => {
    expect(codexInstructions({ ...spec("/w"), roles: [] })).toBe("Plugin instructions.");
  });
});

describe("claude-code harness", () => {
  it("asks a login shell for the CLI once, not once per session", async () => {
    const home = temp("tack-harness-claude-");
    mkdirSync(join(home, "bin"));
    writeFileSync(join(home, ".bash_profile"), `echo asked >> ${home}/shells\nexport PATH=${home}/bin:$PATH\n`);
    writeFileSync(join(home, "bin", "claude"), "#!/bin/sh\nexit 0\n");
    chmodSync(join(home, "bin", "claude"), 0o755);
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
      const harness = new ClaudeCodeHarness();
      const sessions = await Promise.all([harness.start(spec(home)), harness.start(spec(home))]);
      sessions.push(await harness.start(spec(home)));
      await Promise.all(sessions.map((session) => session.close({ force: true })));
    } finally {
      process.env.HOME = before;
    }
    expect(readFileSync(join(home, "shells"), "utf8")).toBe("asked\n");
  });
});

describe("model accounts (as wagent's API accounts)", () => {
  it("codex: one managed provider id for every account, key only by env name", () => {
    const args = codexProviderArgs({ baseUrl: "http://api.llm.example/v1" }, CODEX_TOKEN_ENV);
    expect(args).toContain(`model_provider="${CODEX_PROVIDER_ID}"`);
    expect(args).toContain(`model_providers.${CODEX_PROVIDER_ID}.base_url="http://api.llm.example/v1"`);
    expect(args).toContain(`model_providers.${CODEX_PROVIDER_ID}.env_key="${CODEX_TOKEN_ENV}"`);
    expect(args).toContain(`model_providers.${CODEX_PROVIDER_ID}.supports_websockets=false`);
    expect(codexProviderArgs({ baseUrl: "u", authHeader: "x-api-key" }, "K")).toContain(`model_providers.${CODEX_PROVIDER_ID}.env_http_headers.x-api-key="K"`);
  });

  it("claude: base URL plus bearer token, gateway switches for internal gateways", () => {
    expect(claudeAccountEnv({ baseUrl: "http://gw/claude", gateway: true }, "tok")).toEqual({
      ANTHROPIC_BASE_URL: "http://gw/claude", ANTHROPIC_API_KEY: "", ANTHROPIC_AUTH_TOKEN: "tok",
      CLAUDE_CODE_ENABLE_GATEWAY_MODEL_DISCOVERY: "1", CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS: "1",
    });
    expect(claudeAccountEnv({ baseUrl: "https://api.anthropic.com", authHeader: "x-api-key" }, "tok")).toMatchObject({ ANTHROPIC_API_KEY: "tok", ANTHROPIC_AUTH_TOKEN: "" });
  });

  it("recognizes quota failures", () => {
    expect(isQuotaError("You've hit your usage limit. Upgrade to Pro")).toBe(true);
    for (const spent of ["You exceeded your current quota, please check your plan and billing details.", "insufficient_quota", "Credit balance is too low", "You've hit your limit · resets 3am", "5-hour limit reached", "Your workspace is out of credits", "账户余额不足"]) expect([spent, isQuotaError(spent)]).toEqual([spent, true]);
    // These pass by themselves: the account is fine.
    for (const passing of ["unexpected status 429 Too Many Requests", "Rate limit exceeded", "Quota exceeded for requests per minute", "stream disconnected before completion", "context window exceeded", "insufficient permissions", undefined]) expect([passing, isQuotaError(passing)]).toEqual([passing, false]);
  });

  it("goes by the engine's code first, and by the text where the code leaves it open", () => {
    const failed = (errorCode: string | undefined, error: string) => isQuotaTurn({ status: "failed", error, ...(errorCode !== undefined && { errorCode }) });
    expect(failed("usageLimitExceeded", "Try again later.")).toBe(true);
    expect(failed("billing_error", "")).toBe(true);
    expect(failed("rateLimitExceeded", "usage limit")).toBe(false);
    expect(failed("rate_limit", "You've hit your session limit")).toBe(true);
    expect(failed("rate_limit", "Request rejected (429)")).toBe(false);
    expect(failed("other", "You've hit your usage limit")).toBe(true);
    expect(failed(undefined, "You've hit your usage limit")).toBe(true);
    expect(isQuotaTurn({ status: "completed", answer: "about the usage limit" })).toBe(false);
  });
});

describe("headless descriptions", () => {
  const request: HeadlessSpec = {
    model: "gpt-x",
    effort: "high",
    instructionPath: "/app/instruction.md",
    workdir: "/app",
    logsDir: "/logs/agent",
    provider: { baseUrl: "https://models.example/v1", apiKeyEnv: "MODEL_KEY" },
  };

  it("codex: official exec with the provider by -c, key by env name, rollout under CODEX_HOME=logsDir", () => {
    const launch = new CodexHarness().headless(request);
    expect(launch.argv.slice(0, 2)).toEqual(["codex", "exec"]);
    expect(launch.argv).toContain('model_providers.job.base_url="https://models.example/v1"');
    expect(launch.argv).toContain('model_providers.job.env_key="MODEL_KEY"');
    expect(launch.argv).not.toContain("--ephemeral");
    expect(launch.argv.at(-1)).toBe("-");
    expect(launch.env).toEqual({ CODEX_HOME: "/logs/agent" });
    expect(launch.secretEnv).toEqual(["MODEL_KEY"]);
    expect(launch.stdin).toBe("/app/instruction.md");
    expect(launch.shell).toContain("< /app/instruction.md");
  });

  it("claude-code: official -p with stream-json, transcripts under CLAUDE_CONFIG_DIR=logsDir/sessions", () => {
    const launch = new ClaudeCodeHarness().headless(request);
    expect(launch.argv.slice(0, 2)).toEqual(["claude", "-p"]);
    expect(launch.argv).toContain("stream-json");
    expect(launch.env.CLAUDE_CONFIG_DIR).toBe("/logs/agent/sessions");
    expect(launch.shell).toContain('export ANTHROPIC_AUTH_TOKEN="$MODEL_KEY"');
    expect(launch.env.ANTHROPIC_BASE_URL).toBe("https://models.example/v1");
    expect(launch.shell).toContain("cd /app");
    const xApiKey = new ClaudeCodeHarness().headless({ ...request, provider: { ...request.provider, authHeader: "x-api-key", gateway: true } });
    expect(xApiKey.shell).toContain('export ANTHROPIC_API_KEY="$MODEL_KEY"');
    expect(xApiKey.env.CLAUDE_CODE_DISABLE_EXPERIMENTAL_BETAS).toBe("1");
    expect(JSON.stringify(xApiKey)).not.toContain("sk-");
  });

  it("never involves Tack (spec Q5)", () => {
    for (const launch of [new CodexHarness().headless(request), new ClaudeCodeHarness().headless(request)]) {
      expect(JSON.stringify(launch).toLowerCase()).not.toMatch(/tack/);
    }
  });
});

describe("records", () => {
  it("copies a Claude Code session and its subagents under Harbor's projects layout", async () => {
    const dir = temp("tack-harness-claude-");
    const cwd = "/work/paper one";
    const project = join(dir, "config", "projects", claudeProjectSlug(cwd));
    mkdirSync(join(project, "s-1", "subagents"), { recursive: true });
    writeFileSync(join(project, "s-1.jsonl"), "{}\n");
    writeFileSync(join(project, "s-1", "subagents", "agent-a.jsonl"), "{}\n");
    writeFileSync(join(project, "s-2.jsonl"), "{}\n");
    await copyClaudeSession(join(dir, "config"), cwd, "s-1", join(dir, "record"));
    const kept = join(dir, "record", "sessions", "projects", "-work-paper-one");
    expect(existsSync(join(kept, "s-1.jsonl"))).toBe(true);
    expect(existsSync(join(kept, "s-1", "subagents", "agent-a.jsonl"))).toBe(true);
    expect(existsSync(join(kept, "s-2.jsonl"))).toBe(false);
  });

  it("copies a Codex thread with its subagent descendants found from session_meta", async () => {
    const home = temp("tack-harness-codex-home-");
    const day = join(home, "sessions", "2026", "11", "22");
    mkdirSync(day, { recursive: true });
    const root = "01a2016a-2497-7c83-99e9-35ef3e6b1d92";
    const child = "01a2016b-404b-7071-84a1-dd3c184672af";
    const grandchild = "01a2016c-0000-7000-8000-000000000001";
    const other = "01a2016d-0000-7000-8000-000000000002";
    const meta = (id: string, parent?: string) => `${JSON.stringify({ type: "session_meta", payload: { id, ...(parent !== undefined && { parent_thread_id: parent }) } })}\n`;
    writeFileSync(join(day, `rollout-2026-11-22T12-01-04-${root}.jsonl`), meta(root));
    writeFileSync(join(day, `rollout-2026-11-22T12-03-00-${grandchild}.jsonl`), meta(grandchild, child));
    writeFileSync(join(day, `rollout-2026-11-22T12-02-15-${child}.jsonl`), meta(child, root));
    writeFileSync(join(day, `rollout-2026-11-22T12-04-00-${other}.jsonl`), meta(other));
    const record = temp("tack-harness-record-");
    const copied = (await copyCodexRollouts(home, [root], record)).map((path) => path.split("/").pop());
    expect(copied.sort()).toEqual([`rollout-2026-11-22T12-01-04-${root}.jsonl`, `rollout-2026-11-22T12-02-15-${child}.jsonl`, `rollout-2026-11-22T12-03-00-${grandchild}.jsonl`]);
  });

  it("copies nothing when Codex kept no rollout", async () => {
    expect(await copyCodexRollouts(temp("tack-harness-empty-"), ["t"], temp("tack-harness-record-"))).toEqual([]);
  });
});

describe("Codex thread settings", () => {
  it("lets a bridge tool call run past Codex's 300 s default (foreground workflows run for hours)", () => {
    const settings = threadSettings({ cwd: "/tmp", instructions: "", permissions: "full", toolsUrl: "http://127.0.0.1:1/mcp" } as never);
    expect(settings.config).toEqual({ mcp_servers: { tack: { url: "http://127.0.0.1:1/mcp", default_tools_approval_mode: "approve", tool_timeout_sec: BRIDGE_TOOL_TIMEOUT_SEC } } });
    expect(BRIDGE_TOOL_TIMEOUT_SEC).toBeGreaterThan(24 * 3600);
  });
});
