/** `@tack/claude` against a scripted SDK stream: what is asked of Claude Code, what is told while it works, and how it ends. */
import { describe, expect, it } from "@rstest/core";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type RunSpec, startClaudeRun } from "../../packages/claude/src/run.ts";
import { type AgentOrder, isFatalMessage } from "../../packages/devkit/src/index.ts";

const say = (...content: object[]) => ({ type: "assistant", parent_tool_use_id: null, message: { content } });
const done = (more: object = {}) => ({ type: "result", subtype: "success", is_error: false, result: "fine", terminal_reason: "completed", usage: { input_tokens: 2, cache_read_input_tokens: 5, output_tokens: 3 }, ...more });
const SCHEMA = { type: "object", properties: { n: { type: "number" } } };

async function run(messages: object[], { order, outputSchema, ...spec }: Partial<RunSpec> & { outputSchema?: object } = {}) {
  let asked!: { prompt: string; options: Record<string, unknown> };
  const warned: string[] = [];
  const started = await startClaudeRun(
    { prompt: [{ type: "text", text: "the task" }], signal: new AbortController().signal, outputSchema } as never,
    {
      cwd: "/work", permissionMode: "auto", env: {}, disposeGraceMs: 1, warn: (message) => warned.push(message), spawn: () => ({}) as never, ...spec, ...(order && { order }),
      ask: ((given: typeof asked) => {
        asked = given;
        return Object.assign((async function* () { yield* messages; })(), { close: () => undefined });
      }) as never,
    },
  );
  const result = await started.result;
  await started.dispose();
  return { result, warned, ...asked };
}

describe("@tack/claude", () => {
  it("asks for the model, effort and form it is given, and tells what the agent says and runs", async () => {
    const heard: unknown[] = [];
    const order: AgentOrder = { heard: ({ type, text }) => heard.push(text === undefined ? type : [type, text]), started: (id) => heard.push(id), spent: (tokens) => heard.push(tokens) };
    const { result, options, prompt } = await run(
      [
        { type: "system", subtype: "init", session_id: "s1" },
        say({ type: "text", text: "I look first." }, { type: "tool_use", id: "t", name: "Bash", input: { command: "ls" } }),
        { type: "user", parent_tool_use_id: null, message: { content: [{ type: "tool_result", tool_use_id: "t" }] } },
        { ...say({ type: "text", text: "from a helper" }), parent_tool_use_id: "x" },
        done({ structured_output: { n: 1 } }),
      ],
      { order, model: "m", effort: "high", outputSchema: SCHEMA },
    );
    expect(result).toMatchObject({ stopReason: "completed", structured: { n: 1 } });
    expect(prompt).toBe("the task");
    expect(options).toMatchObject({ model: "m", effort: "high", permissionMode: "auto", persistSession: true, outputFormat: { type: "json_schema", schema: SCHEMA } });
    expect(heard).toEqual(["alive", "s1", ["message", "I look first."], ["command_start", "ls"], ["command", "ls"], "alive", "alive", { input: 7, cached: 5, output: 3 }]);
  });

  it("goes on in a conversation that is kept, and starts anew where it is gone", async () => {
    const CLAUDE_CONFIG_DIR = mkdtempSync(join(tmpdir(), "tack-claude-"));
    mkdirSync(join(CLAUDE_CONFIG_DIR, "projects", "-work"), { recursive: true });
    writeFileSync(join(CLAUDE_CONFIG_DIR, "projects", "-work", "old.jsonl"), "{}\n");
    const again = await run([done()], { env: { CLAUDE_CONFIG_DIR }, order: { resume: { conversation: "old", say: "go on" } } });
    expect([again.prompt, again.options.resume]).toEqual(["go on", "old"]);
    const anew = await run([done()], { env: { CLAUDE_CONFIG_DIR }, order: { resume: { conversation: "lost", say: "go on" } } });
    expect([anew.prompt, anew.options.resume]).toEqual(["the task", undefined]);
    expect(anew.warned).toEqual([expect.stringMatching(/lost.*a new agent takes over/)]);
  });

  it("gives a reader no tool that writes", async () => {
    const { options } = await run([done()], { order: { readOnly: true } });
    for (const tool of ["Bash", "Write", "Edit"]) expect(options.tools).not.toContain(tool);
  });

  it("says why it failed, and that a spent allowance ends all work", async () => {
    const limit = await run([{ ...say(), error: "rate_limit" }, done({ is_error: true, result: "You've hit your weekly limit" })]);
    expect(limit.result).toMatchObject({ stopReason: "error", diagnostic: "Claude Code: usage limit reached: You've hit your weekly limit (rate_limit)" });
    expect(isFatalMessage(limit.result.diagnostic)).toBe(true);
    expect((await run([done()], { outputSchema: SCHEMA })).result.diagnostic).toMatch(/requested form/);
    expect((await run([])).result.diagnostic).toBe("Claude Code: it ended without a result");
  });
});
