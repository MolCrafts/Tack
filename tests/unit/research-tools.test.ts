/**
 * The research plugin's molab tools over an in-memory molab: the tool set,
 * the approval that guards starting compute, knowledge writes, and paged reads.
 */
import { afterEach, beforeEach, describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/research/src/config.js";
import { losslessValue, toDshTool } from "../../packages/research/src/dsh/adapter.js";
import { apply, researchTools } from "../../packages/research/src/index.js";
import { MolabClient } from "../../packages/research/src/molab/client.js";
import { executionRef, parseRef, runRef } from "../../packages/research/src/molab/refs.js";
import { molabReadOutputs } from "../../packages/research/src/tools/read-tools.js";
import { citations } from "../../packages/research/src/tools/records.js";
import { clipJson } from "../../packages/research/src/tools/types.js";
import { researchHarness, type ResearchHarness } from "../research-harness.js";

const DRY_RUN = (experiment: string) => ({
  body: {
    experiment: { id: experiment, name: "screen", path: "experiments/screen" },
    workflow: { name: "screen" },
    source: "code",
    waves: [["build"], ["md", "analyse"]],
    branches: [],
    runs: [{ params: { seq: "ABAB", seed: 1 } }, { params: { seq: "AABB", seed: 1 } }],
    tasks: [],
  },
});

const posts = (h: ResearchHarness) => h.molab.requests.filter((request) => request.startsWith("POST ") && request.endsWith("/executions"));

describe("tool set", () => {
  it("is the molab tools only, each compiling under DSH's tool schema rules", () => {
    const names = researchTools({ config: parseConfig({}) } as never).map((spec) => (toDshTool(spec, () => undefined) as { name: string }).name);
    expect(names).toEqual([
      "molab_context",
      "molab_dry_run",
      "molab_create_experiment",
      "molab_create_run",
      "molab_start_execution",
      "molab_cancel_execution",
      "molab_read_outputs",
      "molab_write_knowledge",
      "molab_delete_knowledge",
    ]);
  });

  it("registers every tool in one effect and disposes them all", () => {
    const registered: string[] = [];
    const disposed: string[] = [];
    let effect: (() => () => void) | undefined;
    apply({
      tools: { register: (tool) => { const name = (tool as { name: string }).name; registered.push(name); return () => disposed.push(name); } },
      get: () => undefined,
      on: () => () => undefined,
      effect: (execute) => { effect = execute; },
    }, {});
    expect(registered).toEqual([]);
    const dispose = effect!();
    expect(registered).toHaveLength(9);
    dispose();
    expect([...disposed].sort()).toEqual([...registered].sort());
  });

  it("leaves no tool registered when a later registration is refused", () => {
    const live = new Set<string>();
    let effect: (() => () => void) | undefined;
    apply({
      tools: { register: (tool) => {
        const name = (tool as { name: string }).name;
        if (name === "molab_write_knowledge") throw new Error("registry refused");
        live.add(name);
        return () => live.delete(name);
      } },
      get: () => undefined,
      on: () => () => undefined,
      effect: (execute) => { effect = execute; },
    }, {});
    expect(() => effect!()).toThrow("registry refused");
    expect([...live]).toEqual([]);
  });

  it("drops values that would not survive JSON before they reach DSH", () => {
    const value = losslessValue({ text: "ok", meta: { kept: { relPath: "a.md" }, gone: undefined } });
    expect(value).toEqual({ text: "ok", meta: { kept: { relPath: "a.md" } } });
  });

  it("validates config and refuses a key it does not declare", () => {
    expect(parseConfig({}).molab.url).toBe("http://localhost:8000");
    expect(() => parseConfig({ molab: { url: "not a url" } })).toThrow(/invalid config/);
    expect(() => parseConfig({ pollSeconds: 30 })).toThrow(/invalid config/);
  });

  it("parses molab refs and sorts citations into sources and cited documents", () => {
    expect(parseRef(executionRef("E1", "R1", "e02"))).toEqual({ experiment: "E1", run: "R1", execution: "e02" });
    expect(() => parseRef("projects/p1")).toThrow(/not a molab/);
    expect(citations([executionRef("E1", "R1", "e02"), "molab:asset/A7", "https://doi.org/10.1/x", "experiments/screen/scratch/out.csv", "experiments/screen/knowledges/plan.md", " ", "molab:asset/A7"])).toEqual({
      sources: [executionRef("E1", "R1", "e02"), "molab:asset/A7", "https://doi.org/10.1/x", "experiments/screen/scratch/out.csv"],
      cites: [{ target: "experiments/screen/knowledges/plan.md" }],
    });
  });
});

describe("molab_start_execution asks the person first", () => {
  let h: ResearchHarness;
  let at: { project: string; experiment: string; run: string };

  beforeEach(async () => {
    h = await researchHarness();
    const seeded = h.molab.seedRun();
    at = { project: "P1", ...seeded };
    h.molab.dryRun(seeded.experiment, DRY_RUN(seeded.experiment));
  });
  afterEach(() => h.close());

  it("starts the attempt once the person approves, after showing the dry run", async () => {
    const value = await h.call("molab_start_execution", { ...at, target: "cluster" }, { approval: "allowed-once" });
    expect(h.asked).toHaveLength(1);
    const [asked] = h.asked;
    expect(asked!.toolName).toBe("molab_start_execution");
    expect(asked!.session).toBe("S1");
    expect(asked!.callId).toMatch(/^call-/);
    expect(asked!.reason).toContain(`initial attempt of run ${at.run} (${runRef(at.experiment, at.run)}) on target cluster`);
    expect(asked!.reason).toContain("wave 1: build");
    expect(asked!.reason).toContain("wave 2: md, analyse");
    expect(asked!.reason).toContain('"seq": "AABB"');
    expect(posts(h)).toHaveLength(1);
    expect(h.molab.executions.get(at.run)!.map((attempt) => attempt.executor.target)).toEqual(["cluster"]);
    expect(value.text).toContain(executionRef(at.experiment, at.run, "e01"));
  });

  it("shows the person the Plans, Decisions and Observations the attempt rests on, never an acceptance criterion", async () => {
    const source = [`molab:experiment/${at.experiment}`];
    const write = (cls: string, name: string, body: string) => h.call("molab_write_knowledge", { cls, name, body, host: "experiments/screen", sources: source });
    await write("Plan", "spec", "Reproduce Fig. 2 of the paper.");
    await write("Decision", "Hydroxide force field", "Literature parameters, not GAFF.");
    await write("Observation", "Source discrepancy: Table 1 units", "Level II: the table and the text disagree.");
    await write("Milestone", "Fig. 2 conductivity", "expected 43.6 within 5%");

    await h.call("molab_start_execution", at, { approval: "allowed-once" });

    const reason = h.asked[0]!.reason!;
    expect(reason).toContain("Review before approving");
    expect(reason).toContain("- Plan: spec (experiments/screen/knowledges/spec.md)");
    expect(reason).toContain("- Decision: Hydroxide force field (experiments/screen/knowledges/hydroxide-force-field.md)");
    expect(reason).toContain("- Observation: Source discrepancy: Table 1 units (experiments/screen/knowledges/source-discrepancy-table-1-units.md)");
    expect(reason).not.toContain("Fig. 2 conductivity");
    expect(reason).not.toContain("43.6");
  });

  it("tells the person when the scope records no Plan or Decision to review", async () => {
    await h.call("molab_start_execution", at, { approval: "allowed-once" });
    expect(h.asked[0]!.reason).toContain("Review before approving: this scope records no Plan, Decision or Observation.");
  });

  it("does not hand the review list to the model", async () => {
    await h.call("molab_write_knowledge", { cls: "Plan", name: "spec", body: "Reproduce Fig. 2.", host: "experiments/screen", sources: [`molab:experiment/${at.experiment}`] });
    const value = await h.call("molab_start_execution", at, { approval: "allowed-once" });
    expect(value.text).not.toContain("Review before approving");
  });

  for (const [outcome, message] of [["rejected", /declined/], ["cancelled", /withdrawn/], ["unavailable", /no one can approve/]] as const) {
    it(`starts nothing when the approval is ${outcome}`, async () => {
      await expect(h.call("molab_start_execution", at, { approval: outcome })).rejects.toThrow(message);
      expect(h.asked).toHaveLength(1);
      expect(posts(h)).toEqual([]);
      expect(h.molab.executions.get(at.run)).toEqual([]);
    });
  }

  it("fails closed when the host composes no approval service", async () => {
    await expect(h.call("molab_start_execution", at)).rejects.toThrow(/Not started: no one can approve/);
    expect(posts(h)).toEqual([]);
  });

  it("fails closed when the call has no agent to ask on behalf of", async () => {
    await expect(h.call("molab_start_execution", at, { approval: "allowed-once", noAgent: true })).rejects.toThrow(/no one can approve/);
    expect(h.asked).toEqual([]);
    expect(posts(h)).toEqual([]);
  });

  it("asks nothing and starts nothing when there is no workflow to show", async () => {
    const other = h.molab.seedRun();
    await expect(h.call("molab_start_execution", { project: "P1", ...other }, { approval: "allowed-once" })).rejects.toThrow(/no workflow is stored/);
    expect(h.asked).toEqual([]);
    expect(posts(h)).toEqual([]);
  });

  it("cancels an attempt it started", async () => {
    await h.call("molab_start_execution", at, { approval: "allowed-once" });
    await h.call("molab_cancel_execution", { ...at, execution: "e01" });
    expect(h.molab.executions.get(at.run)![0]!.status).toBe("cancelled");
  });
});

describe("knowledge documents", () => {
  let h: ResearchHarness;
  beforeEach(async () => {
    h = await researchHarness();
  });
  afterEach(() => h.close());

  it("writes a Report with its sources and the documents it cites in one request", async () => {
    const { experiment, run } = h.molab.seedRun();
    await h.call("molab_write_knowledge", { cls: "Plan", name: "Sequence plan", body: "Compare ABAB with AABB.", host: "experiments/screen", sources: [`molab:experiment/${experiment}`] });
    h.molab.plantFile("experiments/screen/scratch/sigma.csv");
    const value = await h.call("molab_write_knowledge", {
      cls: "Report",
      name: "Sequence conductivity",
      body: "AABB conducts 1.3x better ([run](molab:asset/A1)).",
      host: "experiments/screen",
      sources: [executionRef(experiment, run, "e01"), "molab:asset/A1", "experiments/screen/scratch/sigma.csv", "experiments/screen/knowledges/sequence-plan.md"],
    });
    const path = "experiments/screen/knowledges/sequence-conductivity.md";
    expect(value.text).toContain(path);
    const doc = h.molab.docs.get(path)!;
    expect(doc.cls).toBe("Report");
    expect(doc.createdBy).toBe("tack");
    expect(doc.sources).toEqual([executionRef(experiment, run, "e01"), "molab:asset/A1", "experiments/screen/scratch/sigma.csv"]);
    expect(doc.edges).toEqual([{ target: "experiments/screen/knowledges/sequence-plan.md", role: "cites" }]);
  });

  it("rewrites the document in place under the same name", async () => {
    await h.call("molab_write_knowledge", { cls: "Note", name: "Open questions", body: "first" });
    await h.call("molab_write_knowledge", { cls: "Note", name: "Open questions", body: "second" });
    expect(h.molab.rewrites).toEqual(["knowledges/open-questions.md"]);
    expect(h.molab.docs.get("knowledges/open-questions.md")!.body).toBe("second");
  });

  it("files Literature with its bibliographic fields and reference source", async () => {
    await h.call("molab_write_knowledge", {
      cls: "Literature",
      name: "Ion transport in block copolymers",
      body: "Blocky sequences raise conductivity.",
      sources: ["https://doi.org/10.1021/ma000000"],
      fields: { title: "Ion transport in block copolymers", authors: ["A. Author"], year: 2021, doi: "10.1021/ma000000", pdf_asset_id: "A9" },
    });
    const doc = h.molab.docs.get("knowledges/ion-transport-in-block-copolymers.md")!;
    expect(doc.fields).toEqual({ title: "Ion transport in block copolymers", authors: ["A. Author"], year: 2021, doi: "10.1021/ma000000", pdf_asset_id: "A9" });
    expect(doc.sources).toEqual(["https://doi.org/10.1021/ma000000"]);
  });

  it("writes a Goal, which needs no source", async () => {
    const value = await h.call("molab_write_knowledge", { cls: "Goal", name: "Conductivity target", body: "Reach 40 mS/cm; verify with run evidence." });
    expect(value.text).toBe("Wrote Goal knowledges/conductivity-target.md.");
    expect(h.molab.docs.get("knowledges/conductivity-target.md")!.sources).toEqual([]);
  });

  it("writes a Manuscript as the whole LaTeX paper, which molab stores as .tex", async () => {
    const paper = "\\documentclass{revtex4-2}\n\\begin{document}\nShear thinning~\\cite{petravic2003}.\n\\end{document}\n";
    const value = await h.call("molab_write_knowledge", { cls: "Manuscript", name: "NaCl NEMD", body: paper });
    expect(value.text).toBe("Wrote Manuscript knowledges/nacl-nemd.tex.");
    expect(h.molab.docs.get("knowledges/nacl-nemd.tex")!.body).toBe(paper);
  });

  it("hands molab's refusal back to the agent and writes nothing", async () => {
    await expect(h.call("molab_write_knowledge", { cls: "Finding", name: "AABB wins", body: "AABB conducts better.", sources: ["https://doi.org/10.1/x"] })).rejects.toThrow(/knowledge\.unanchored/);
    await expect(h.call("molab_write_knowledge", { cls: "Note", name: "Dangling", body: "x", sources: ["knowledges/missing.md"] })).rejects.toThrow(/names nothing/);
    await expect(h.call("molab_write_knowledge", { cls: "Delegation", name: "Old", body: "x" } as never)).rejects.toThrow(/"cls" must be one of/);
    expect(h.molab.docs.size).toBe(0);
  });

  it("deletes a document, and reports one that does not exist", async () => {
    await h.call("molab_write_knowledge", { cls: "Note", name: "Duplicate", body: "x" });
    await h.call("molab_delete_knowledge", { path: "knowledges/duplicate.md" });
    expect(h.molab.deleted).toEqual(["knowledges/duplicate.md"]);
    await expect(h.call("molab_delete_knowledge", { path: "knowledges/duplicate.md" })).rejects.toThrow(/404/);
  });

  it("finds written knowledge through the context's search hits", async () => {
    await h.call("molab_write_knowledge", { cls: "Hypothesis", name: "Blocky conducts", body: "Blocky sequences conduct better." });
    const value = await h.call("molab_context", { query: "blocky", section: "hits" });
    const page = (value.meta as { page: { hits: { path: string; title: string; cls: string }[] } }).page;
    expect(page.hits).toEqual([{ path: "knowledges/blocky-conducts.md", title: "Blocky conducts", cls: "Hypothesis", tags: [], snippet: "Blocky sequences conduct better.", source: "workspace" }]);
  });
});

describe("runs consume registered assets", () => {
  let h: ResearchHarness;
  beforeEach(async () => {
    h = await researchHarness();
  });
  afterEach(() => h.close());

  it("sends each cited asset's id as the run's inputs", async () => {
    const experiment = (await h.call("molab_create_experiment", { project: "P1", name: "eq-conductivity" })).meta as { id: string };
    const value = await h.call("molab_create_run", {
      project: "P1",
      experiment: experiment.id,
      params: { state: "liquid", seed: 1 },
      inputs: ["molab:asset/A7", "molab:asset/B2"],
    });
    expect((value.meta as { inputs: string[] }).inputs).toEqual(["A7", "B2"]);
  });

  it("refuses an input that is not an asset ref and creates nothing", async () => {
    const experiment = (await h.call("molab_create_experiment", { project: "P1", name: "eq-conductivity" })).meta as { id: string };
    const before = h.molab.requests.length;
    await expect(h.call("molab_create_run", { project: "P1", experiment: experiment.id, params: {}, inputs: ["molab:experiment/E1"] })).rejects.toThrow(/asset ref/);
    expect(h.molab.requests.slice(before)).toEqual([]);
  });
});

describe("reading molab", () => {
  let h: ResearchHarness;
  beforeEach(async () => {
    h = await researchHarness();
  });
  afterEach(() => h.close());

  it("previews a workflow without writing anything", async () => {
    const { experiment } = h.molab.seedRun();
    h.molab.dryRun(experiment, DRY_RUN(experiment));
    const before = h.molab.requests.length;
    const value = await h.call("molab_dry_run", { project: "P1", experiment });
    expect(value.text).toContain("Source: code");
    expect(value.text).toContain("wave 2: md, analyse");
    expect(h.molab.requests.slice(before).every((request) => request.startsWith("GET "))).toBe(true);
  });

  it("returns every context row through explicit pages", async () => {
    for (let i = 0; i < 25; i++) h.molab.seedRun();
    type Page = { page: { recentRuns: { runId: string; ref: string }[] }; pagination: { recentRuns: { total: number; nextOffset: number | null } } };
    const pages: Page[] = [];
    for (const offset of [0, 10, 20]) pages.push((await h.call("molab_context", { section: "recentRuns", offset, limit: 10 })).meta as Page);
    expect(pages[0]!.pagination.recentRuns).toMatchObject({ total: 25, nextOffset: 10 });
    expect(pages[2]!.pagination.recentRuns.nextOffset).toBe(null);
    expect(new Set(pages.flatMap((page) => page.page.recentRuns.map((run) => run.runId))).size).toBe(25);
    expect(pages[0]!.page.recentRuns[0]!.ref).toMatch(/^molab:experiment\/E\d+\/run\/R\d+$/);
  });
});

describe("execution outputs", () => {
  it("refuses outputs whose assets belong to another run, execution or project", async () => {
    for (const wrong of [{ runId: "other", executionId: "e01", projectId: "P1" }, { runId: "R1", executionId: "e02", projectId: "P1" }, { runId: "R1", executionId: "e01", projectId: "P2" }]) {
      const client = new MolabClient({
        url: "http://molab.test",
        fetch: async (input) =>
          new Response(JSON.stringify(String(input).endsWith("/outputs") ? { executionId: "e01", assets: [{ id: "a1", ...wrong }] } : { id: "R1", name: "r", path: "r", experimentId: "E1", projectId: "P1" })),
      });
      await expect(client.outputs({ project: "P1", experiment: "E1", run: "R1" }, "e01")).rejects.toThrow("mixed evidence");
    }
  });

  it("pages output lists and leaves raw logs out of the default result", async () => {
    const outputs = { executionId: "e01", stdout: "x".repeat(100000), results: { checks: true }, assets: Array.from({ length: 25 }, (_, id) => ({ id: `a${id}` })), evidence: [], unregistered: [] };
    const tool = molabReadOutputs({ molab: { outputs: async () => outputs } } as never);
    const result = await tool.execute({ project: "P1", experiment: "E1", run: "R1", execution: "e01", offset: 20, limit: 10 }, { signal: new AbortController().signal });
    const value = JSON.parse(result.text);
    expect(value.assets).toHaveLength(5);
    expect(value.pagination.assets).toMatchObject({ total: 25, nextOffset: null });
    expect(value.stdout).toBeUndefined();
    expect(value.stdoutAvailable).toBe(true);
    expect(value.results).toEqual({ checks: true });
  });

  it("marks a clipped JSON value as truncated and keeps it parseable", () => {
    expect(JSON.parse(clipJson({ data: "x".repeat(2000) }, 100))).toMatchObject({ truncated: true });
  });
});
