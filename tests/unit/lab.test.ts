/**
 * `@tack/lab`: the protocol values are pinned to what molab's own functions
 * return for the same inputs (computed with molab's Python), and the writer's
 * records are checked for the fields molab's models require.
 */
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import {
  assetSlug,
  contentDigest,
  definitionHash,
  entitySlug,
  experimentDefinitionHash,
  findWorkspaceRoot,
  openWorkspace,
  readDoc,
  readRunView,
  readState,
  resolveWorkspaceRoot,
  runDefinitionHash,
  runSlug,
  slugify,
  uuid7,
  writeAtomic,
} from "../../packages/lab/src/index.js";

const temp = (): string => mkdtempSync(join(tmpdir(), "tack-lab-"));
const software = { id: "tack", type: "software" as const, name: "Tack" };

describe("protocol values match molab", () => {
  it("hashes canonical JSON like compute_definition_hash", () => {
    expect(definitionHash({ b: [1, "é", null, true], a: { z: 1.5, y: "x" } })).toBe("sha256:3b0bb619aa6c21f96d92030910b4e9915061ce2cdac45d5e5fbb9959c954ba10");
    expect(runDefinitionHash("rev-1", { item: "q1", batch: "demo" })).toBe("sha256:0036b879a1e8c9e3a51070fd006cc2cb070f754662f371f2fa02b919c552558a");
    expect(experimentDefinitionHash({ name: "question flow", description: "出题流程", tags: [], parameter_space: {} })).toBe(
      "sha256:2b0ddecbec84222b5057fc5b735a4f1c44aa272d9b0b6a348dc980e9d66090ee",
    );
  });

  it("names directories like naming.py and asset_repository.py", () => {
    expect(runSlug({ temperature_K: 423, engine: "atomiverse", flag: true, x: [1, 2] }, "sha256:abcdef0123")).toBe("engine=atomiverse_flag=yes_temperature_K=423_x=1-2");
    expect(runSlug({}, "sha256:abcdef0123")).toBe("abcdef01");
    expect(slugify("  Hello_World -- Test! ")).toBe("hello-world-test");
    expect(slugify("强场 电流_平台", 50, true)).toBe("强场-电流-平台");
    expect(entitySlug("!!!", "sha256:0123456789ab")).toBe("01234567");
    expect(assetSlug("Package v1 (final)", "batch=demo_item=q1")).toBe("batch-demo-item-q1--package-v1-final");
  });

  it("digests a directory tree like compute_content_hash", () => {
    const dir = temp();
    mkdirSync(join(dir, "a-b"));
    writeFileSync(join(dir, "a-b", "x.txt"), "1");
    mkdirSync(join(dir, "a"));
    writeFileSync(join(dir, "a", "b.txt"), "22");
    writeFileSync(join(dir, "z.txt"), "333");
    expect(contentDigest(dir)).toEqual({ digest: "sha256:c51566bae3246a9830b1520dcc4368448e5a09b0493fb56000b5737332a0b588", size: 6, kind: "directory" });
  });

  it("mints ordered UUIDv7 ids", () => {
    const ids = Array.from({ length: 50 }, () => uuid7());
    for (const id of ids) expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect([...ids].sort()).toEqual(ids);
  });
});

describe("workspace writer", () => {
  it("finds the root from a working directory, else takes the host workspace", () => {
    const host = temp();
    const cwd = join(host, "sub", "dir");
    mkdirSync(cwd, { recursive: true });
    expect(findWorkspaceRoot(cwd)).toBeUndefined();
    expect(resolveWorkspaceRoot(cwd, ["/elsewhere", host])).toBe(host);
    expect(resolveWorkspaceRoot(cwd, [])).toBeUndefined();
    openWorkspace(host);
    expect(findWorkspaceRoot(cwd)).toBe(host);
    expect(resolveWorkspaceRoot(cwd, [])).toBe(host);
  });

  it("writes records once and reopens them by name", () => {
    const root = temp();
    const ws = openWorkspace(root, { name: "lab" });
    const project = ws.project("Task Forge");
    const experiment = project.experiment("question flow");
    const run = experiment.run({ batch: "demo", item: "q1" });
    expect(openWorkspace(root).id).toBe(ws.id);
    expect(ws.project("Task Forge").id).toBe(project.id);
    expect(project.experiment("question flow").revisionId).toBe(experiment.revisionId);
    expect(experiment.run({ item: "q1", batch: "demo" }).id).toBe(run.id);
    const record = readDoc(join(run.dir, "index.md"))!.record;
    expect(run.dir.endsWith("projects/task-forge/experiments/question-flow/runs/batch=demo_item=q1")).toBe(true);
    expect(record).toMatchObject({ type: "workspace.run", experiment_revision_id: experiment.revisionId });
    for (const entity of [ws, project, experiment, run]) {
      expect(readDoc(join(entity.dir, "index.md"))!.record).not.toHaveProperty("schema_version");
    }
    expect(record.definition_hash).toBe(runDefinitionHash(experiment.revisionId, { batch: "demo", item: "q1" }));
    expect(experiment.runs().map((item) => item.id)).toEqual([run.id]);
    expect(run.ref).toBe(`molab:experiment/${experiment.id}/run/${run.id}`);
  });

  it("runs an execution: journal tasks, log, heartbeat, seal", () => {
    const run = openWorkspace(temp()).project("p").experiment("e").run({ item: "a" });
    const execution = run.start({ createdBy: software, executor: { dsh_session_id: "s-1" }, workflowName: "flow", tasks: [{ id: "stage01" }, { id: "stage02" }] });
    expect(execution.id).toBe("e01");
    // molab reads the attempt directory's own time; there is no heartbeat file.
    utimesSync(execution.dir, new Date(0), new Date(0));
    execution.heartbeat();
    expect(Date.now() - statSync(execution.dir).mtimeMs).toBeLessThan(5_000);
    expect(existsSync(join(execution.dir, "alive"))).toBe(false);
    execution.task("stage01", { status: "running" });
    execution.task("stage01", { status: "completed" });
    execution.task("round-01", { status: "failed", type: "blind", error: "no score" });
    execution.log("one");
    const journal = execution.journal();
    expect(journal).toMatchObject({ loops: [], parallels: [], links: [], workflow_name: "flow" });
    expect(journal).not.toHaveProperty("schema_version");
    expect(journal.task_configs.map((task) => [task.task_id, task.status])).toEqual([["stage01", "completed"], ["stage02", "pending"], ["round-01", "failed"]]);
    expect(journal.task_configs[0]!.finished_at).not.toBeNull();
    expect(readFileSync(join(execution.dir, "run.log"), "utf8")).toBe("one\n");
    const record = execution.record();
    expect(Object.keys(record).sort()).toEqual(
      ["based_on_execution_id", "created_at", "created_by", "environment", "executor", "id", "mode", "project_id", "run_id", "seq", "started_at", "status"].sort(),
    );
    expect(record).toMatchObject({ seq: 1, status: "running", executor: { kind: "tack", dsh_session_id: "s-1" } });
    execution.seal("succeeded");
    expect(execution.sealed).toBe(true);
    expect(() => execution.task("stage02", { status: "running" })).toThrow(/sealed/);
    const next = run.start({ createdBy: software, mode: "resume", basedOn: "e01" });
    expect(next.id).toBe("e02");
    expect(run.latest()?.id).toBe("e02");
    next.seal("failed", "boom");
    expect(next.record()).toMatchObject({ status: "failed", error: { message: "boom" }, based_on_execution_id: "e01" });
  });

  it("registers products in the run's slot and writes knowledge with links", () => {
    const root = temp();
    const source = join(root, "package");
    mkdirSync(source);
    writeFileSync(join(source, "task.toml"), "x");
    const experiment = openWorkspace(join(root, "ws")).project("p").experiment("e");
    const run = experiment.run({ item: "a" });
    const execution = run.start({ createdBy: software });
    const asset = execution.asset({ title: "Package v1", source, createdBy: software, task: "stage03" });
    expect(asset.dir).toBe(join(experiment.dir, "assets", "item-a--package-v1"));
    const again = execution.asset({ title: "Package v1", source, createdBy: software });
    expect(again.id).toBe(asset.id);
    const meta = JSON.parse(readFileSync(join(asset.dir, "asset.json"), "utf8"));
    expect(meta).not.toHaveProperty("schema_version");
    execution.seal("succeeded");
    expect(() => execution.asset({ title: "Package v1", source, createdBy: software })).toThrow(/sealed/);
    expect(meta).toMatchObject({ title: "Package v1", file: "payload", content: { kind: "directory", size: 1 }, origin: { kind: "execution", run_id: run.id, execution_id: "e01" } });
    const path = run.knowledge({ cls: "Note", name: "设计简报", body: "# 设计简报\n", createdBy: "Tack", links: [{ role: "cites", label: "package", target: asset.ref }] });
    expect(path).toBe(join(run.dir, "knowledges", "设计简报.md"));
    const doc = readDoc(path)!;
    expect(doc.record).toMatchObject({ class: "Note", name: "设计简报", created_by: "Tack", tags: [] });
    expect(doc.body).toContain(`- [@cites package](${asset.ref})`);
  });
});

it("reads only the requested item, its latest execution, document roles and package assets", async () => {
  const root = temp();
  const experiment = openWorkspace(root).project("taskforge").experiment("Test batch");
  const run = experiment.run({ item: "q1" });
  const options = { createdBy: software, executor: { plugin: "@tack/taskforge" } };
  run.start(options).seal("failed");
  const execution = run.start(options);
  execution.task("grade", { status: "running" });
  const source = join(root, "example.txt");
  writeFileSync(source, "example");
  execution.asset({ title: "package v1", source, createdBy: software });
  run.knowledge({ cls: "Note", name: "Brief", createdBy: "test", body: "Brief", links: [{ role: "derived_from", label: "item", target: run.ref }] });
  const read = (item: string) => readRunView(root, "taskforge", "Test batch", { parameters: { item } });
  expect(await read("unknown")).toBeUndefined();
  expect(await read("q1")).toMatchObject({
    execution: "e02", task_configs: [{ task_id: "grade", status: "running" }],
    docs: [{ file: "brief.md", links: [{ role: "derived_from", target: run.ref }] }],
    assets: [{ title: "package v1", execution: "e02" }],
  });
});

describe("state files", () => {
  it("a missing file is undefined; one that cannot be used is kept beside a new one, never over an earlier one", () => {
    const dir = temp();
    const path = join(dir, "sessions.json");
    const warned: string[] = [];
    const warn = (message: string) => void warned.push(message);
    expect(readState(path, warn)).toBeUndefined();
    expect(warned).toEqual([]);
    writeAtomic(path, '{"a":"1"}');
    expect(readState(path, warn)).toEqual({ a: "1" });
    writeAtomic(path, '{"a":"1');
    expect(readState(path, warn)).toBeUndefined();
    writeAtomic(path, "[]");
    expect(readState(path, warn, (value) => !Array.isArray(value))).toBeUndefined();
    expect(readdirSync(dir).sort()).toEqual(["sessions.json.bad", "sessions.json.bad-2"]);
    expect(readFileSync(`${path}.bad`, "utf8")).toBe('{"a":"1');
    expect(readFileSync(`${path}.bad-2`, "utf8")).toBe("[]");
    expect(warned).toEqual([expect.stringContaining(`${path}.bad`), expect.stringContaining("expected shape")]);
  });

  it("writes a private file with the mode asked for", () => {
    const path = join(temp(), "deep", "review.json");
    writeAtomic(path, "{}", 0o600);
    expect(statSync(path).mode & 0o777).toBe(0o600);
  });
});
