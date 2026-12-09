/**
 * The Workflows panel on a live `tack web`: the browser module is in the
 * page's boot graph, the panel API lists a session's saved workflows, starts
 * one under that session on the provider the person picked, and follows the
 * run (phases, agents, return value) to its end. The run also reaches the
 * session as DSH's own workflow records, and its owner hears the job finish.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, FAKE_KEY, FAKE_KEY_ENV, type FakeModel, fakeProviderCommands, startFakeModel } from "../fake-model.js";
import { spawnTack, startWeb, tempHome, type WebHost } from "../helpers.js";

let home: string;
let workdir: string;
let model: FakeModel;
let web: WebHost;

const ECHO = `export const meta = { name: "echo-loop", description: "One worker", phases: [{ title: "Ask" }, { title: "Done" }] }
phase("Ask")
const answer = await agent("Reply with the word pong.", { label: "pong" })
phase("Done")
return { answer }
`;

beforeAll(async () => {
  home = tempHome();
  workdir = mkdtempSync(join(tmpdir(), "tack-workflows-web-"));
  mkdirSync(join(workdir, ".claude", "workflows"), { recursive: true });
  writeFileSync(join(workdir, ".claude", "workflows", "echo-loop.js"), ECHO);
  model = await startFakeModel();
  const tack = (args: string[], input?: string) => spawnTack(args, { home, cwd: workdir, ...(input !== undefined && { input }) });
  for (const args of fakeProviderCommands(model)) expect((await tack(args)).code).toBe(0);
  expect((await tack(["auth", "set", FAKE_KEY_ENV], FAKE_KEY)).code).toBe(0);
  web = await startWeb(home, "web", workdir, {});
}, 180_000);

afterAll(async () => {
  web?.close();
  await model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

describe("Workflows panel on tack web", () => {
  it("ships its browser module in the page's boot graph", async () => {
    const page = await (await web.request("/")).text();
    expect(page).toContain("@tack/workflows");
  });

  it("lists, starts and follows a saved workflow for a session", async () => {
    const { workspace } = (await web.call("workspace/create", { request: { path: workdir } })) as { workspace: { workspaceId: string } };
    const { sessionId } = (await web.call("session/create", { request: { workspaceId: workspace.workspaceId } })) as { sessionId: string };

    const listed = (await (await web.request(`/api/tack/workflows?session=${sessionId}`)).json()) as { cwd: string; provider: string; providers: string[]; workflows: { name: string; origin: string }[] };
    expect(listed.provider).toBe("codex");
    expect(listed.providers).toEqual(expect.arrayContaining(["codex", "claude-code", "spawn"]));
    expect(listed.workflows.find((w) => w.name === "echo-loop")?.origin).toBe("claude");

    // The child answers; the owner session then hears the completion and replies.
    model.script([{ text: "pong" }, { text: "noted" }]);
    const started = await web.request("/api/tack/workflows", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ action: "run", session: sessionId, name: "echo-loop", provider: "spawn" }) });
    const body = (await started.json()) as { runId: string; jobId: string; provider: string; error?: string };
    expect(started.status, body.error).toBe(200);
    expect(body.provider).toBe("spawn");
    expect(body.jobId).toMatch(/^workflow-/);

    let run: { status: string; phase?: string; agents: { label: string; outcome: string }[]; value?: { answer: string }; saved?: { jobId: string } } | undefined;
    const deadline = Date.now() + 60_000;
    while (Date.now() < deadline) {
      run = ((await (await web.request(`/api/tack/workflows?run=${body.runId}`)).json()) as { run: typeof run }).run;
      if (run?.status !== "running") break;
      await new Promise((done) => setTimeout(done, 200));
    }
    expect(run?.status).toBe("completed");
    expect(run?.phase).toBe("Done");
    expect(run?.agents).toEqual([expect.objectContaining({ label: "pong", outcome: "completed" })]);
    expect(run?.value).toEqual({ answer: "pong" });
    expect(run?.saved?.jobId).toBe(body.jobId);

    // The owner session is told the job finished (its value waits behind job_output, as for DSH's own workflow tool).
    const notice = async () => model.agentRequests().some((request) => request.messages.some((m) => contentText(m.content).includes(`job ${body.jobId} (workflow: echo-loop) finished [status: completed`)));
    const until = Date.now() + 60_000;
    while (!(await notice()) && Date.now() < until) await new Promise((done) => setTimeout(done, 200));
    expect(await notice()).toBe(true);
  }, 120_000);
});
