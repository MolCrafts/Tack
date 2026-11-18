/**
 * Saved workflows through `tack run`, against the scripted local model:
 * `workflow_list` finds a Claude-format file in `.tack/workflows` and the
 * workflows Tack ships; `workflow_run` runs it on DSH's own engine (in the
 * foreground: a headless run ends with its turn), its `agent()` goes to the
 * subagent provider named for the run, Claude/Grok-only agent options reach
 * the child as instructions, and the tool returns the script's value.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, FAKE_KEY, FAKE_KEY_ENV, type FakeModel, fakeProviderCommands, startFakeModel } from "../fake-model.js";
import { spawnTack, tempHome } from "../helpers.js";

let home: string;
let workdir: string;
let model: FakeModel;

const tack = (args: string[], input?: string) => spawnTack(args, { home, cwd: workdir, ...(input !== undefined && { input }) });

const ECHO = `export const meta = {
  name: "echo-loop",
  description: "One worker that answers, for tests",
  phases: [{ title: "Ask" }],
}

phase("Ask")
const answer = await agent("Reply with the word pong.", { label: "pong", isolation: "worktree", capability_mode: "read-only" })
log("worker answered")
return { answer, topic: args.topic }
`;

beforeAll(async () => {
  home = tempHome();
  workdir = mkdtempSync(join(tmpdir(), "tack-workflows-work-"));
  mkdirSync(join(workdir, ".tack", "workflows"), { recursive: true });
  writeFileSync(join(workdir, ".tack", "workflows", "echo-loop.js"), ECHO);
  mkdirSync(join(workdir, ".grok", "workflows"), { recursive: true });
  writeFileSync(join(workdir, ".grok", "workflows", "old-loop.rhai"), "let meta = #{ name: \"old-loop\" };\n");
  model = await startFakeModel();
  for (const args of fakeProviderCommands(model)) expect((await tack(args)).code).toBe(0);
  expect((await tack(["auth", "set", FAKE_KEY_ENV], FAKE_KEY)).code).toBe(0);
}, 120_000);

afterAll(async () => {
  await model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

describe("saved workflows in tack run", () => {
  it("lists project, shipped and untranslated Grok workflows", async () => {
    model.script([{ tool: "workflow_list", arguments: {} }, { text: "listed" }]);
    const before = model.agentRequests().length;
    const result = await tack(["run", "list workflows"]);
    expect(result.code, result.stderr).toBe(0);
    const requests = model.agentRequests().slice(before);
    expect(requests[0]!.tools).toEqual(expect.arrayContaining(["workflow_list", "workflow_run", "workflow"]));
    const listed = JSON.parse(contentText(requests[1]!.messages.find((m) => m.role === "tool")?.content)) as { defaultProvider: string; workflows: { name: string; origin: string; problem?: string }[] };
    expect(listed.defaultProvider).toBe("codex");
    expect(listed.workflows.find((w) => w.name === "echo-loop")?.origin).toBe("tack");
    expect(listed.workflows.find((w) => w.name === "auto-iterate")?.origin).toBe("bundled");
    expect(listed.workflows.find((w) => w.name === "old-loop")?.problem).toMatch(/translate/);
  });

  it("runs a saved workflow on the named provider and returns its value", async () => {
    // Every model request takes the next step, whoever asks: the parent's call, the child's answer, the parent's reply.
    model.script([
      { tool: "workflow_run", arguments: { name: "echo-loop", provider: "spawn", args: { topic: "ping" } } },
      { text: "pong" },
      { text: "done" },
    ]);
    const before = model.agentRequests().length;
    const result = await tack(["run", "run the echo-loop workflow"]);
    expect(result.code, result.stderr).toBe(0);
    expect(result.stderr).not.toContain("did not activate");
    const requests = model.agentRequests().slice(before);
    const all = requests.flatMap((request) => request.messages.map((m) => contentText(m.content)));
    // The child got the prompt with the compat instructions instead of an option the engine rejects.
    const child = all.find((text) => text.includes("Reply with the word pong."));
    expect(child).toBeDefined();
    expect(child).toMatch(/^READ-ONLY/);
    expect(child).toContain("ISOLATION:");
    expect(result.stdout.trim()).toBe("done");
    // The tool result carries the script's return value.
    const done = all.find((text) => text.includes('workflow "echo-loop" completed (1 agent)'));
    expect(done, all.join("\n---\n")).toBeDefined();
    expect(done).toContain('"topic": "ping"');
    expect(done).toContain('"answer": "pong"');
  }, 120_000);

  it("refuses a provider that is not mounted and names the available ones", async () => {
    model.script([{ tool: "workflow_run", arguments: { name: "echo-loop", provider: "nope" } }, { text: "refused" }]);
    const before = model.agentRequests().length;
    const result = await tack(["run", "run it on nope"]);
    expect(result.code, result.stderr).toBe(0);
    const tool = model.agentRequests().slice(before)[1]!.messages.find((m) => m.role === "tool");
    expect(contentText(tool?.content)).toMatch(/provider "nope" is not mounted here; available: .*codex/);
  });
});
