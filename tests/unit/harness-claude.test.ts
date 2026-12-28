/**
 * The Claude Code harness against a scripted CLI that speaks the Agent SDK's
 * stream-json protocol: which turn a result ends, how it ended, what it used,
 * what happens when the CLI goes away, and what a resume needs. The access
 * policy is tested as the options and answers the real CLI enforces.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { claudeAccess, toolPolicy, writable } from "../../packages/harness/src/claude/access.js";
import { ClaudeCodeHarness } from "../../packages/harness/src/claude/harness.js";
import type { Permissions, SessionSpec } from "../../packages/harness/src/types.js";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "tack-harness-claude-")));
  dirs.push(dir);
  return dir;
}

/** A `claude` that answers each message by its text; every line it reads goes to `log`. */
function fakeClaude(dir: string): { binary: string; log: () => Record<string, never>[] } {
  const binary = join(dir, "claude");
  const log = join(dir, "log");
  writeFileSync(log, "");
  writeFileSync(binary, `#!${process.execPath}
const fs = require("node:fs");
const send = (m) => process.stdout.write(JSON.stringify({ session_id: "s", uuid: "u", ...m }) + "\\n");
const usage = { input_tokens: 10, cache_read_input_tokens: 100, cache_creation_input_tokens: 20, output_tokens: 5 };
const result = (m) => send({ type: "result", subtype: "success", is_error: false, result: "", errors: [], usage, terminal_reason: "completed", ...m });
const say = (error) => send({ type: "assistant", parent_tool_use_id: null, error, message: { role: "assistant", content: [{ type: "text", text: "said" }] } });
let held;
require("node:readline").createInterface({ input: process.stdin }).on("close", () => process.exit(0)).on("line", (line) => {
  fs.appendFileSync(${JSON.stringify(log)}, line + "\\n");
  const m = JSON.parse(line);
  if (m.type === "control_request") {
    send({ type: "control_response", response: { subtype: "success", request_id: m.request_id, response: {} } });
    if (m.request.subtype === "interrupt" && held) result({ subtype: "error_during_execution", is_error: true, terminal_reason: "aborted_streaming", errors: ["[diagnostic]"], user_message_uuid: held });
    return;
  }
  if (m.type !== "user") return;
  const mine = { user_message_uuid: m.uuid };
  switch (m.message.content) {
    case "hold": held = m.uuid; return;
    case "quit": say(); return setTimeout(() => process.exit(0), 50);
    case "other turn first":
      result({ result: "a background task finished", origin: { kind: "task-notification" } });
      result({ result: "an older message", user_message_uuid: "someone-else" });
      return result({ result: "mine", user_message_uuid: "last-of-batch", user_message_uuids: [m.uuid, "last-of-batch"] });
    case "no credit": say("billing_error"); return result({ is_error: true, result: "Credit balance is too low", terminal_reason: "api_error", ...mine });
    case "errors": return result({ subtype: "error_during_execution", is_error: true, errors: ["first", "second"], terminal_reason: "model_error", ...mine });
    default: say(); return result({ result: "ok", ...mine });
  }
});
`);
  chmodSync(binary, 0o755);
  return { binary, log: () => readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, never>) };
}

function spec(dir: string, permissions: Permissions = "full"): SessionSpec {
  return { cwd: dir, instructions: "Be brief.", permissions, env: { CLAUDE_CONFIG_DIR: join(dir, "config") } };
}

async function open(): Promise<{ dir: string; session: Awaited<ReturnType<ClaudeCodeHarness["start"]>>; harness: ClaudeCodeHarness }> {
  const dir = temp();
  const harness = new ClaudeCodeHarness({ binary: fakeClaude(dir).binary });
  return { dir, harness, session: await harness.start(spec(dir)) };
}

describe("claude-code turns", () => {
  it("counts cached input inside the input tokens, as every engine", async () => {
    const { session } = await open();
    expect(await session.send("hi")).toEqual({ status: "completed", answer: "ok", usage: { inputTokens: 130, cachedInputTokens: 100, cacheWriteInputTokens: 20, outputTokens: 5 } });
    await session.close();
  });

  it("reports why a turn failed, with a code, and never as the agent's answer", async () => {
    const { session } = await open();
    const spent = await session.send("no credit");
    expect(spent).toMatchObject({ status: "failed", error: "Credit balance is too low", errorCode: "billing_error" });
    expect(spent.answer).toBeUndefined();
    expect(await session.send("errors")).toMatchObject({ status: "failed", error: "first\nsecond", errorCode: "model_error" });
    expect((await session.send("hi")).status).toBe("completed");
    await session.close();
  });

  it("calls a stopped turn interrupted", async () => {
    const { session } = await open();
    const turn = session.send("hold");
    setTimeout(() => void session.interrupt(), 300);
    expect(await turn).toMatchObject({ status: "interrupted" });
    expect(session.status()).toBe("idle");
    await session.close();
  });

  it("ends a turn with its own result, not with that of a turn Claude Code opened itself", async () => {
    const { session } = await open();
    expect((await session.send("other turn first")).answer).toBe("mine");
    await session.close();
  });

  it("fails the session when the CLI ends, so the next message does not wait forever", async () => {
    const { session } = await open();
    expect(await session.send("quit")).toMatchObject({ status: "failed" });
    expect(session.status()).toBe("failed");
    await expect(session.send("hi")).rejects.toThrow(/is failed/);
    await session.close();
  });
});

describe("claude-code resume", () => {
  it("rejects a conversation Claude Code no longer has, and resumes one it kept for any directory", async () => {
    const { dir, harness, session } = await open();
    await session.close();
    await expect(harness.resume("gone", spec(dir))).rejects.toThrow("no conversation gone");
    mkdirSync(join(dir, "config", "projects", "-elsewhere"), { recursive: true });
    writeFileSync(join(dir, "config", "projects", "-elsewhere", "kept.jsonl"), "{}\n");
    const resumed = await harness.resume("kept", spec(dir));
    expect((await resumed.send("hi")).status).toBe("completed");
    await resumed.close();
  });
});

describe("claude-code access levels", () => {
  const PREFIX = "mcp__tack__";
  const ask = async (permissions: Permissions, cwd: string, tool: string, input: Record<string, unknown> = {}) =>
    (await toolPolicy(permissions, cwd, PREFIX)(tool, input, { signal: new AbortController().signal, toolUseID: "t", requestId: "r" } as never))!.behavior;

  it("read-only offers no tool that writes, keeps the plugins' tools, and does not use plan mode", async () => {
    const access = claudeAccess("read-only", "/w", PREFIX);
    expect(access.permissionMode).toBe("default");
    for (const tool of ["Bash", "Write", "Edit", "NotebookEdit", "Monitor", "Skill"]) {
      expect(access.tools).not.toContain(tool);
      expect([tool, await ask("read-only", "/w", tool, { file_path: "/w/a" })]).toEqual([tool, "deny"]);
    }
    expect(await ask("read-only", "/w", "Read")).toBe("allow");
    expect(await ask("read-only", "/w", `${PREFIX}subagent_codex`)).toBe("allow");
  });

  it("workspace-write runs commands in the sandbox or not at all, and refuses what it does not know", async () => {
    expect(claudeAccess("workspace-write", "/w", PREFIX).sandbox).toEqual({ enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false });
    expect(claudeAccess("workspace-write", "/w", PREFIX).disallowedTools).toContain("EnterWorktree");
    expect(await ask("workspace-write", "/w", "Bash", { command: "ls" })).toBe("allow");
    expect(await ask("workspace-write", "/w", "SomeNewTool")).toBe("deny");
    expect(await ask("workspace-write", "/w", `${PREFIX}t`)).toBe("allow");
  });

  it("workspace-write edits only the workspace and the temporary directory", async () => {
    const cwd = temp();
    symlinkSync(homedir(), join(cwd, "link"));
    expect(writable(join(cwd, "new", "file.ts"), cwd)).toBe(true);
    expect(writable("file.ts", cwd)).toBe(true);
    expect(writable(join(tmpdir(), "x"), join(homedir(), "w"))).toBe(true);
    for (const path of [join(homedir(), ".zshrc"), "~/.zshrc", join(cwd, "link", ".zshrc"), join(cwd, ".git", "hooks", "pre-commit"), "/etc/hosts"]) expect([path, writable(path, cwd)]).toEqual([path, false]);
    expect(await ask("workspace-write", cwd, "Write", { file_path: "/etc/hosts" })).toBe("deny");
    expect(await ask("workspace-write", cwd, "NotebookEdit", { notebook_path: join(cwd, "a.ipynb") })).toBe("allow");
    expect(await ask("workspace-write", cwd, "Edit", {})).toBe("deny");
  });

  it("full limits nothing", async () => {
    expect(claudeAccess("full", "/w", PREFIX).sandbox).toBeUndefined();
    expect(await ask("full", "/w", "Write", { file_path: "/etc/hosts" })).toBe("allow");
  });
});
