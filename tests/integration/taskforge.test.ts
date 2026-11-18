/**
 * taskforge installed as an ordinary plugin package into a Tack profile and
 * driven by the scripted model (tests/fake-model.ts): its TaskFoundry tools,
 * persona and knowledge contract reach the agent, and a stage call returns
 * TaskFoundry's receipt (a stand-in checkout).
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, FAKE_KEY, FAKE_KEY_ENV, type FakeModel, fakeProviderCommands, startFakeModel } from "../fake-model.js";
import { REPO_ROOT, spawnTack, tempHome } from "../helpers.js";

let home: string;
let work: string;
let model: FakeModel;
let patch: string;

const tack = (args: string[], input?: string) => spawnTack(args, { home, cwd: work, ...(input !== undefined && { input }) });

beforeAll(async () => {
  home = tempHome();
  work = mkdtempSync(join(tmpdir(), "taskforge-int-"));
  model = await startFakeModel();
  for (const args of fakeProviderCommands(model)) expect((await tack(args)).code).toBe(0);
  expect((await tack(["auth", "set", FAKE_KEY_ENV], FAKE_KEY)).code).toBe(0);
  const pack = mkdtempSync(join(tmpdir(), "taskforge-pack-"));
  execFileSync("npm", ["pack", join(REPO_ROOT, "packages", "taskforge"), "--pack-destination", pack, "--silent"], { stdio: "ignore" });
  const tarball = join(pack, readdirSync(pack).find((entry) => entry.endsWith(".tgz"))!);
  const added = await tack(["plugin", "add", tarball]);
  expect(added.code, added.stderr).toBe(0);
  rmSync(pack, { recursive: true, force: true });
  const root = join(work, "TaskFoundry");
  mkdirSync(join(root, "stage01_intake"), { recursive: true });
  writeFileSync(join(root, "stage01_intake", "__init__.py"), "");
  writeFileSync(join(root, "stage01_intake", "__main__.py"), "import json, sys\nprint(json.dumps({'status': 'prepared', 'argv': sys.argv[1:]}))\n");
  patch = join(work, "taskforge.patch.yml");
  writeFileSync(patch, `- id: taskforge\n  config: ${JSON.stringify({ taskfoundry: { root, python: "python3" } })}\n`);
}, 600_000);

afterAll(async () => {
  await model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(work, { recursive: true, force: true });
});

describe("taskforge in a Tack profile", () => {
  it("offers the TaskFoundry tools, persona and knowledge contract, and returns stage receipts", async () => {
    model.script([{ tool: "tf_stage", arguments: { stage: "stage01_intake", args: ["prepare", "--request", "r.json"] } }, { text: "prepared" }]);
    const before = model.agentRequests().length;
    const result = await tack(["run", "--patch", patch, "start a TaskFoundry task"]);
    expect(result.code, result.stderr).toBe(0);
    const requests = model.agentRequests().slice(before);
    for (const name of ["tf_stage", "tf_research", "tf_env", "tf_blind", "tf_blind_status", "paper_ingest"]) expect(requests[0]!.tools, result.stderr.slice(-3000)).toContain(name);
    const system = requests[0]!.messages.filter((message) => message.role === "system").map((message) => contentText(message.content)).join("\n");
    expect(system).toContain("Scientific question authoring (taskforge = TaskFoundry)");
    expect(system).toContain("How to save your work");
    const tool = contentText(requests[1]!.messages.filter((message) => message.role === "tool").at(-1)?.content);
    expect(tool).toMatch(/^ok \(exit 0\)/u);
    expect(tool).toContain('"status": "prepared"');
  });
});
