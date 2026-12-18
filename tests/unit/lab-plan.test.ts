/**
 * Progressive molab Plans through `@tack/lab`: created once, grown by
 * appended segments that leave earlier text and the frontmatter untouched,
 * guarded by the revision the writer read; the same operations behind the
 * agent's tools and `tack lab plan`.
 */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { run as labCommand } from "../../packages/lab/src/command.js";
import { planSegments as browserSegments } from "../../packages/research/client/plan.js";
import {
  apply,
  appendPlan,
  createPlan,
  defaultPlanHost,
  listPlans,
  openWorkspace,
  PlanError,
  planSegments,
  readPlan,
  runPlanOperation,
} from "../../packages/lab/src/index.js";

function workspace() {
  const root = mkdtempSync(join(tmpdir(), "tack-plan-"));
  const ws = openWorkspace(root, { name: "ws" });
  const project = ws.project("polymer");
  const experiment = project.experiment("screen");
  const goal = project.knowledge({ cls: "Goal", name: "goal", body: "# Goal\n", createdBy: "test" });
  return { root, project, experiment, goal };
}

const errorOf = (run: () => unknown): PlanError => {
  try {
    run();
  } catch (error) {
    if (error instanceof PlanError) return error;
    throw error;
  }
  throw new Error("no error");
};

describe("progressive Plans", () => {
  it("creates a Plan with its sources and refuses a second create of the same name", () => {
    const { root } = workspace();
    const plan = createPlan(root, { host: "projects/polymer", name: "Tg plan", body: "# Tg plan\n\n## Question\n\nDoes PEO Tg converge?\n", sources: ["projects/polymer/knowledges/goal.md", "molab:project/abc"], createdBy: "claude-code" });
    expect(plan.path).toBe("projects/polymer/knowledges/tg-plan.md");
    expect(plan.segments).toBe(1);
    expect(plan.segmentList[0]!.title).toBe("Tg plan");
    const text = readFileSync(join(root, plan.path), "utf8");
    expect(text).toMatch(/^---\nclass: Plan\nname: Tg plan\ncreated_by: claude-code\n/u);
    expect(text).toContain("- [@cites goal.md](goal.md)\n");
    expect(text).toContain("- [@derived_from abc](molab:project/abc)\n");
    expect(errorOf(() => createPlan(root, { host: "projects/polymer", name: "Tg plan", body: "# x", sources: ["molab:project/abc"], createdBy: "x" })).code).toBe("conflict");
    expect(errorOf(() => createPlan(root, { host: "projects/polymer", name: "No source", body: "# x", sources: [], createdBy: "x" })).code).toBe("bad-request");
    expect(errorOf(() => createPlan(root, { host: "projects/polymer", name: "Bad source", body: "# x", sources: ["projects/polymer/missing.md"], createdBy: "x" })).code).toBe("bad-request");
  });

  it("appends segments without touching earlier text, the frontmatter or the relations order", () => {
    const { root } = workspace();
    const first = createPlan(root, { host: "projects/polymer", name: "Tg plan", body: "# Tg plan\n\n## 1. Question\n\nDoes PEO Tg converge?", sources: ["projects/polymer/knowledges/goal.md"], createdBy: "claude-code" });
    const path = join(root, first.path);
    // molab's own writer quotes created_at; an append keeps that byte for byte.
    writeFileSync(path, readFileSync(path, "utf8").replace(/created_at: .*\n/u, "created_at: '2026-12-16T11:08:39+00:00'\n"));
    const before = readFileSync(path, "utf8");
    const second = appendPlan(root, { host: "projects/polymer", name: "Tg plan", title: "Phase II: cooling rates", body: "Add 10 and 100 K/ns.", sources: ["molab:run/r1"], createdBy: "codex", session: "session-1", base: readPlan(root, { host: "projects/polymer", name: "Tg plan" }).revision });
    const after = readFileSync(path, "utf8");
    expect(after.startsWith(before.split("- [@cites")[0]!.trimEnd())).toBe(true);
    expect(after).toContain("created_at: '2026-12-16T11:08:39+00:00'\n");
    expect(second.segments).toBe(2);
    expect(second.segmentList[1]).toMatchObject({ n: 2, title: "Phase II: cooling rates", body: "## Phase II: cooling rates\n\nAdd 10 and 100 K/ns.", by: "codex", session: "session-1" });
    // The heading inside the first segment is not a segment boundary.
    expect(second.segmentList[0]!.body).toContain("## 1. Question");
    // Relations stay one trailing block, old first.
    expect(after.trimEnd().split("\n").slice(-2)).toEqual(["- [@cites goal.md](goal.md)", "- [@derived_from r1](molab:run/r1)"]);
    const third = appendPlan(root, { host: "projects/polymer", name: "Tg plan", title: "Phase III", body: "## Phase III\n\nFit windows.", createdBy: "codex" });
    expect(third.segmentList[2]!.body).toBe("## Phase III\n\nFit windows.");
    const narrative = readFileSync(path, "utf8").split("---\n").slice(2).join("---\n").replace(/\n- \[@[\s\S]*$/u, "");
    expect(planSegments(narrative).length).toBe(3);
    // The Research canvas parses the same segments in the browser.
    expect(browserSegments(narrative)).toEqual(planSegments(narrative).map(({ n, body, at, by }) => ({ n, body, ...(at !== undefined && { at }), ...(by !== undefined && { by }) })));
  });

  it("refuses an append over a newer revision and hands back the current Plan", () => {
    const { root } = workspace();
    const plan = createPlan(root, { name: "Plan", body: "# Plan", sources: ["molab:project/p"], createdBy: "a" });
    appendPlan(root, { name: "Plan", title: "A", body: "first writer", createdBy: "a", base: plan.revision });
    const error = errorOf(() => appendPlan(root, { name: "Plan", title: "B", body: "second writer", createdBy: "b", base: plan.revision }));
    expect(error.code).toBe("conflict");
    expect(error.current?.segments).toBe(2);
    expect(error.current?.segmentList[1]!.title).toBe("A");
  });

  it("refuses segment markers and relations lists inside a body, and Plans outside workspace entities", () => {
    const { root } = workspace();
    createPlan(root, { name: "Plan", body: "# Plan", sources: ["molab:project/p"], createdBy: "a" });
    expect(errorOf(() => appendPlan(root, { name: "Plan", title: "X", body: "<!-- tack:plan-segment n=9 -->", createdBy: "a" })).code).toBe("bad-request");
    expect(errorOf(() => appendPlan(root, { name: "Plan", title: "X", body: "text\n\n- [@cites a](a.md)", createdBy: "a" })).code).toBe("bad-request");
    expect(errorOf(() => readPlan(root, { host: "projects", name: "Plan" })).code).toBe("not-found");
    expect(errorOf(() => readPlan(root, { host: "../x", name: "Plan" })).code).toBe("bad-request");
    expect(errorOf(() => appendPlan(root, { name: "Missing", title: "X", body: "y", createdBy: "a" })).code).toBe("not-found");
  });

  it("lists every Plan and defaults the host to the deepest entity holding the directory", () => {
    const { root, experiment } = workspace();
    createPlan(root, { name: "Top", body: "# Top", sources: ["molab:project/p"], createdBy: "a" });
    createPlan(root, { host: "projects/polymer/experiments/screen", name: "Screen", body: "# Screen", sources: ["molab:project/p"], createdBy: "a" });
    expect(listPlans(root).map((plan) => plan.path)).toEqual(["knowledges/top.md", "projects/polymer/experiments/screen/knowledges/screen.md"]);
    expect(defaultPlanHost(root, join(experiment.dir, "work"))).toBe("projects/polymer/experiments/screen");
    expect(defaultPlanHost(root, root)).toBe(".");
  });
});

describe("plan operations", () => {
  it("run the same way for every client and reject unknown arguments", () => {
    const { root, project } = workspace();
    const scope = { root, cwd: project.dir, createdBy: "agent", session: "session-9" };
    const created = runPlanOperation("lab_plan_create", { name: "P", body: "# P", sources: ["projects/polymer/knowledges/goal.md"] }, scope);
    expect(Array.isArray(created) ? undefined : created.host).toBe("projects/polymer");
    const appended = runPlanOperation("lab_plan_append", { name: "P", title: "Next", body: "more" }, scope);
    expect(Array.isArray(appended) ? undefined : appended.segmentList[1]!.session).toBe("session-9");
    expect(() => runPlanOperation("lab_plan_read", { name: "P", extra: 1 }, scope)).toThrow("takes no extra");
  });

  it("register as agent tools that write into the calling session's workspace", async () => {
    const { root, project } = workspace();
    const tools = new Map<string, { execute(args: unknown, exec: unknown): Promise<{ text: string; meta: Record<string, unknown> }> }>();
    apply({ tools: { register: (tool: unknown) => void tools.set((tool as { name: string }).name, tool as never) }, get: () => undefined }, { createdBy: "claude-code" });
    expect([...tools.keys()]).toEqual(["lab_plan_list", "lab_plan_read", "lab_plan_create", "lab_plan_append"]);
    const agent = { session: { id: "session-7", header: { cwd: project.dir } } };
    const value = await tools.get("lab_plan_create")!.execute({ name: "P", body: "# P", sources: ["molab:project/p"] }, { agent });
    expect(value.meta).toMatchObject({ path: "projects/polymer/knowledges/p.md", segments: 1 });
    expect(readFileSync(join(root, "projects/polymer/knowledges/p.md"), "utf8")).toContain("created_by: claude-code");
  });

  it("back `tack lab plan` with JSON output and fixed exit codes", async () => {
    const { root, project } = workspace();
    createPlan(root, { host: "projects/polymer", name: "P", body: "# P", sources: ["molab:project/p"], createdBy: "a" });
    const out: string[] = [];
    const ctx = { out: (text: string) => void out.push(text), err: (text: string) => void out.push(text) };
    const cwd = process.cwd();
    process.chdir(project.dir);
    try {
      expect(await labCommand(["plan", "show", "P", "--json"], ctx)).toBe(0);
      const plan = JSON.parse(out.pop()!) as { revision: string; segments: number };
      expect(plan.segments).toBe(1);
      expect(await labCommand(["plan", "show", "Nope", "--json"], ctx)).toBe(4);
      expect(JSON.parse(out.pop()!)).toMatchObject({ error: { code: "not-found" } });
      const body = join(root, "segment.md");
      writeFileSync(body, "Phase II text");
      expect(await labCommand(["plan", "append", "P", "--title", "Phase II", "--body-file", body, "--base", plan.revision, "--json"], ctx)).toBe(0);
      out.pop();
      expect(await labCommand(["plan", "append", "P", "--title", "Stale", "--body-file", body, "--base", plan.revision, "--json"], ctx)).toBe(6);
      expect(JSON.parse(out.pop()!)).toMatchObject({ error: { code: "conflict", current: { segments: 2 } } });
    } finally {
      process.chdir(cwd);
    }
  });
});
