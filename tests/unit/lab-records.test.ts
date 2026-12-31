/** What the writer of molab's format must not lose or mix up: other people's files, names, assets, history. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { recordTarget } from "../../packages/codex/src/record.js";
import { createPlan, findWorkspaceRoot, hideRecords, listPlans, openWorkspace, readDoc, readPlan, readRunView } from "../../packages/lab/src/index.js";

const temp = (): string => mkdtempSync(join(tmpdir(), "tack-lab-"));
const software = { id: "tack", type: "software" as const };
const tick = (ms: number) => new Promise((next) => setTimeout(next, ms));
const git = (root: string, ...args: string[]) => execFileSync("git", ["-C", root, ...args], { encoding: "utf8" });

describe("a project's own files", () => {
  it("an index.md that is no molab record is never written over", () => {
    for (const text of ["---\ntitle: My docs\nlayout: home\n---\n# Docs\n", "# Docs\n", "---\nname: [broken\n---\n# Docs\n"]) {
      const root = temp();
      writeFileSync(join(root, "index.md"), text);
      expect(() => openWorkspace(root)).toThrow(join(root, "index.md"));
      expect(readFileSync(join(root, "index.md"), "utf8")).toBe(text);
    }
    const empty = temp();
    writeFileSync(join(empty, "index.md"), "\n");
    expect(openWorkspace(empty).id).toBe(openWorkspace(empty).id);
  });

  it("a checkout hides the records from git; a workspace whose history molab keeps does not, and loses what was hidden before", () => {
    const code = temp();
    git(code, "init", "-q");
    hideRecords(code);
    hideRecords(code);
    const exclude = (root: string) => readFileSync(join(root, ".git", "info", "exclude"), "utf8");
    expect(exclude(code).match(/\/projects\//gu)).toHaveLength(1);
    openWorkspace(code).project("p");
    // The Codex plugin records its runs in every workspace.
    const target = recordTarget(code, undefined);
    if (target.kind !== "directory") throw new Error("a workspace is where its runs are recorded");
    mkdirSync(target.dir, { recursive: true });
    writeFileSync(join(target.dir, "run.jsonl"), "{}\n");
    expect(git(code, "status", "--porcelain")).toBe("");

    // A worktree has a file where a checkout has its .git directory.
    git(code, "-c", "user.name=t", "-c", "user.email=t@t", "commit", "-q", "--allow-empty", "-m", "first");
    writeFileSync(join(code, ".git", "info", "exclude"), "");
    const tree = join(temp(), "tree");
    git(code, "worktree", "add", "-q", tree);
    hideRecords(tree);
    openWorkspace(tree).project("p");
    expect(git(tree, "status", "--porcelain")).toBe("");

    for (const ignore of ["# molab workspace history.\n.molab/\n", "dist/\n\n# Added by molab: managed rules this file was missing.\n.molab/\n"]) {
      const lab = temp();
      git(lab, "init", "-q");
      writeFileSync(join(lab, ".git", "info", "exclude"), "/projects/\n# mine\n*.swp\n# Tack records (molab workspace format)\n/index.md\n/projects/\n/other/\n");
      writeFileSync(join(lab, ".gitignore"), ignore);
      hideRecords(lab);
      expect(exclude(lab)).toBe("/projects/\n# mine\n*.swp\n/other/\n");
    }
  });
});

describe("names", () => {
  it("two names with one slug are two entities, a renamed one is still the same, and one without Latin letters is found again", async () => {
    const ws = openWorkspace(temp());
    const project = ws.project("p");
    const [a, b] = [project.experiment("Foo Bar"), project.experiment("foo-bar")];
    expect(a.id).not.toBe(b.id);
    expect(basename(a.dir)).toBe("foo-bar");
    expect(basename(b.dir)).toMatch(/^foo-bar-[0-9a-f]{8}$/);
    expect([project.experiment("Foo Bar").id, project.experiment("foo-bar").id]).toEqual([a.id, b.id]);
    const path = join(a.dir, "index.md");
    writeFileSync(path, readFileSync(path, "utf8").replace("name: Foo Bar", "name: Glass study"));
    expect(project.experiment("Foo Bar").id).toBe(a.id);
    const [flow, other] = [project.experiment("出题流程"), project.experiment("强场")];
    expect(flow.id).not.toBe(other.id);
    expect(project.experiment("出题流程").id).toBe(flow.id);
    // As earlier versions named it.
    const old = join(project.dir, "experiments", "0199aaaa");
    mkdirSync(old);
    writeFileSync(join(old, "index.md"), readFileSync(join(flow.dir, "index.md"), "utf8").replace(flow.id, "old-id").replace("出题流程", "旧名"));
    expect(project.experiment("旧名").id).toBe("old-id");

    const run = b.run({ item: "a" });
    run.start({ createdBy: software, executor: { plugin: "@tack/p" }, workflowName: "w", tasks: [{ id: "t" }] });
    expect(await readRunView(ws.dir, "p", "foo-bar", { parameters: { item: "a" } })).toMatchObject({ experiment: basename(b.dir) });
  });
});

describe("assets", () => {
  const source = (text: string, name = "a.txt") => {
    const path = join(temp(), name);
    writeFileSync(path, text);
    return path;
  };

  it("the same title replaces an asset and keeps its id; another title with the same slot gets its own", () => {
    const host = openWorkspace(temp()).project("p");
    const add = (title: string, text: string) => host.importAsset({ title, source: source(text), createdBy: software });
    const first = add("Energy (eV)", "1");
    const other = add("Energy eV", "2");
    expect([basename(first.dir), basename(other.dir)]).toEqual(["energy-ev", expect.stringMatching(/^energy-ev-[0-9a-f]{8}$/)]);
    const [current, energy, flow] = [add("电流", "3"), add("能量", "4"), add("流程", "5")];
    expect(basename(current.dir)).toBe("asset");
    expect(new Set([current, energy, flow].map((item) => item.dir)).size).toBe(3);
    expect(add("能量", "6")).toMatchObject({ id: energy.id, dir: energy.dir });
    expect([current, energy, other, first].map((item) => readFileSync(item.path, "utf8"))).toEqual(["3", "6", "2", "1"]);
    // A new file name leaves nothing of the old one.
    host.importAsset({ title: "Energy (eV)", source: source("7", "b.txt"), createdBy: software });
    expect(readdirSync(first.dir).sort()).toEqual(["asset.json", "b.txt"]);
    expect(readdirSync(join(host.dir, "assets")).filter((name) => name.startsWith("."))).toEqual([]);
  });

  it("a write that fails leaves the old asset whole, and one cut short between the two renames is taken up again", () => {
    const host = openWorkspace(temp()).project("p");
    const add = (from: string, tags = {}) => host.importAsset({ title: "t", source: from, createdBy: software, tags });
    const kept = add(source("old"));
    // It fails when the new bytes are there already: no JSON holds a bigint.
    expect(() => add(source("new"), { size: 1n })).toThrow(/BigInt/);
    expect(() => add(join(temp(), "none"))).toThrow();
    expect(readFileSync(kept.path, "utf8")).toBe("old");
    expect(readdirSync(join(host.dir, "assets"))).toEqual(["t"]);
    execFileSync("mv", [kept.dir, join(host.dir, "assets", ".t.old")]);
    mkdirSync(join(host.dir, "assets", ".t.99999.1.tmp"));
    utimesSync(join(host.dir, "assets", ".t.99999.1.tmp"), new Date(0), new Date(0));
    expect(add(source("newer")).id).toBe(kept.id);
    expect(readdirSync(join(host.dir, "assets"))).toEqual(["t"]);
  });
});

describe("one broken file", () => {
  it("hides no workspace and no other Plan, and is not written over", () => {
    const root = temp();
    openWorkspace(root);
    mkdirSync(join(root, "sub"));
    writeFileSync(join(root, "sub", "index.md"), "---\na: [\n---\n");
    expect(findWorkspaceRoot(join(root, "sub"))).toBe(root);
    writeFileSync(join(root, "goal.md"), "x");
    createPlan(root, { name: "Good", body: "# Good", sources: ["goal.md"], createdBy: "t" });
    const broken = "---\nclass: Plan\nname: a: b: [\n---\n# Bad\n";
    writeFileSync(join(root, "knowledges", "bad.md"), broken);
    writeFileSync(join(root, "knowledges", "note.md"), "---\nclass: Note\nname: [\n---\n");
    expect(listPlans(root).map((plan) => [plan.name, plan.problem === undefined])).toEqual([["bad", false], ["Good", true]]);
    expect(() => readPlan(root, { name: "bad" })).toThrow(/knowledges\/bad\.md cannot be read/);
    expect(readFileSync(join(root, "knowledges", "bad.md"), "utf8")).toBe(broken);
  });
});

it("knowledge() writes no Plan and replaces none but its own writer's", () => {
  const root = temp();
  const ws = openWorkspace(root);
  writeFileSync(join(root, "goal.md"), "x");
  expect(() => ws.knowledge({ cls: "Plan", name: "x", body: "x", createdBy: "t" })).toThrow(/createPlan/);
  createPlan(root, { name: "Tg", body: "# Tg", sources: ["goal.md"], createdBy: "agent" });
  expect(() => ws.knowledge({ cls: "Note", name: "Tg", body: "x", createdBy: "t" })).toThrow(/appendPlan/);
  ws.knowledge({ cls: "Report", name: "Tg", body: "x", createdBy: "agent" });
  expect(readDoc(join(root, "knowledges", "tg.md"))!.record.class).toBe("Report");
});

it("the heartbeat goes on after a beat that failed, and ends with the attempt", async () => {
  const execution = openWorkspace(temp()).project("p").experiment("e").run({ a: 1 }).start({ createdBy: software });
  const record = join(execution.dir, "execution.json");
  const text = readFileSync(record, "utf8");
  const stop = execution.keepAlive(10);
  const age = () => Date.now() - statSync(execution.dir).mtimeMs;
  try {
    writeFileSync(record, "{");
    await tick(60);
    writeFileSync(record, text);
    utimesSync(execution.dir, new Date(0), new Date(0));
    await tick(60);
    expect(age()).toBeLessThan(5_000);
    execution.seal("succeeded");
    utimesSync(execution.dir, new Date(0), new Date(0));
    await tick(60);
    expect(age()).toBeGreaterThan(5_000);
    expect(existsSync(join(execution.dir, "alive"))).toBe(false);
  } finally {
    stop();
  }
});
