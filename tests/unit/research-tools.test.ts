/**
 * The research plugin's molab tools over an in-memory molab: the tool set,
 * starting compute (dry run first, no approval step), knowledge writes, and paged reads.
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
    const names = researchTools({ config: parseConfig({}) } as never).map((spec) => (toDshTool(spec) as { name: string }).name);
    expect(names).toEqual([
      "molab_context",
      "molab_read_knowledge",
      "molab_targets",
      "molab_execution_status",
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

  // What the session binding needs beside the tools: storage, the hook, the HTTP route.
  const sessionHost = {
    get: () => undefined,
    on: () => () => undefined,
    storageDomain: { open: async () => ({ table: () => new Map(), close: async () => {} }) },
    inject: () => undefined,
    logger: { warn: () => {} },
  };

  it("registers every tool in one effect and disposes them all", async () => {
    const registered: string[] = [];
    const disposed: string[] = [];
    let effect: (() => () => void) | undefined;
    await apply({
      tools: { register: (tool) => { const name = (tool as { name: string }).name; registered.push(name); return () => disposed.push(name); } },
      ...sessionHost,
      effect: (execute, label) => { if (label === "tack-research: tools") effect = execute as () => () => void; },
    }, {});
    expect(registered).toEqual([]);
    const dispose = effect!();
    expect(registered).toHaveLength(12);
    dispose();
    expect([...disposed].sort()).toEqual([...registered].sort());
  });

  it("leaves no tool registered when a later registration is refused", async () => {
    const live = new Set<string>();
    let effect: (() => () => void) | undefined;
    await apply({
      tools: { register: (tool) => {
        const name = (tool as { name: string }).name;
        if (name === "molab_write_knowledge") throw new Error("registry refused");
        live.add(name);
        return () => live.delete(name);
      } },
      ...sessionHost,
      effect: (execute, label) => { if (label === "tack-research: tools") effect = execute as () => () => void; },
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

describe("molab_start_execution", () => {
  let h: ResearchHarness;
  let at: { project: string; experiment: string; run: string };

  beforeEach(async () => {
    h = await researchHarness();
    const seeded = h.molab.seedRun();
    at = { project: "P1", ...seeded };
    h.molab.dryRun(seeded.experiment, DRY_RUN(seeded.experiment));
  });
  afterEach(() => h.close());

  it("resumes a budgeted pilot by key and checks the exact attempt before acceptance", async () => {
    h.deps.config.requireResearchBudget = true;
    await expect(h.call("molab_start_execution", at)).rejects.toThrow(/both/);
    expect((await h.call("molab_targets", {})).text).toContain("cluster");
    const reservation = { key: "pilot", run: runRef(at.experiment, at.run), amount: 15 };
    const decision = { cls: "Decision", name: "Budget", sources: [reservation.run] };
    const write = (status: string, reservations = [reservation]) => h.call("molab_write_knowledge", {
      ...decision, fields: { status }, body: JSON.stringify({ target: "cluster", unit: "GPU-minutes", limit: 15, reservations }),
    });
    const args = { ...at, budgetPath: "knowledges/budget.md", target: "cluster", requestKey: "pilot" };
    const submit = (overrides = {}) => h.call("molab_start_execution", { ...args, ...overrides });
    await write("open");
    await expect(submit()).rejects.toThrow(/confirmation/);
    await write("made", [reservation, { ...reservation, key: "retry" }]);
    await expect(submit()).rejects.toThrow(/exceed/);
    await write("made", [reservation, reservation]);
    await expect(submit()).rejects.toThrow(/Duplicate/);
    await write("made");
    await expect(submit({ target: "local" })).rejects.toThrow(/target/);
    await expect(submit({ run: "another" })).rejects.toThrow(/reservation/);
    await expect(submit({ requestKey: "retry" })).rejects.toThrow(/reservation/);
    await expect(h.call("molab_start_execution", { ...at, budgetPath: args.budgetPath })).rejects.toThrow(/both/);
    expect(posts(h)).toHaveLength(0);
    h.molab.link(args.budgetPath, reservation.run, "derived_from");
    await submit();
    await submit();
    expect(h.molab.executions.get(at.run)).toHaveLength(1);
    const attempt = { ...at, execution: "e01" };
    expect((await h.call("molab_execution_status", attempt)).text).toContain("queued");
    const path = `/api/projects/P1/experiments/${at.experiment}/runs/${at.run}`;
    expect(h.molab.requests.slice(-2)).toEqual([`GET ${path}`, `GET ${path}/executions/e01`]);
    h.molab.settle(at.run, "e01", "succeeded");
    expect((await h.call("molab_execution_status", attempt)).text).toContain("succeeded");
    h.molab.outputs("e01", { executionId: "e02" });
    await expect(h.call("molab_read_outputs", attempt)).rejects.toThrow(/another attempt/);
  });

  it("reads the whole Goal across pages after a session resumes", async () => {
    await h.call("molab_write_knowledge", { cls: "Goal", name: "Spec", body: "x".repeat(8000) + "final criterion" });
    const path = "knowledges/spec.md";
    expect((await h.call("molab_read_knowledge", { path })).meta).toMatchObject({ cls: "Goal", nextOffset: 8000 });
    expect((await h.call("molab_read_knowledge", { path, offset: 8000 })).meta).toMatchObject({ body: "final criterion", nextOffset: null });
  });

  it("starts the attempt at once after a successful dry run, with no approval step", async () => {
    const value = await h.call("molab_start_execution", { ...at, target: "cluster" });
    expect(posts(h)).toHaveLength(1);
    expect(h.molab.executions.get(at.run)!.map((attempt) => attempt.executor.target)).toEqual(["cluster"]);
    expect(value.text).toContain(executionRef(at.experiment, at.run, "e01"));
    expect(value.text).not.toMatch(/approv/iu);
  });

  it("names the experiment by id in every ref, also when the call names it by name", async () => {
    const byName = { ...at, experiment: "screen-1" };
    const started = await h.call("molab_start_execution", byName);
    expect(started.text).toContain(executionRef(at.experiment, at.run, "e01"));
    expect(started.text).not.toContain("molab:experiment/screen-1");
    const cancelled = await h.call("molab_cancel_execution", { ...byName, execution: "e01" });
    expect(cancelled.text).toContain(executionRef(at.experiment, at.run, "e01"));
    const created = await h.call("molab_create_run", { project: "P1", experiment: "screen-1", params: { seq: "ABBA" } });
    expect(created.text).toMatch(new RegExp(`ref molab:experiment/${at.experiment}/run/`, "u"));
  });

  it("starts nothing when there is no workflow to dry-run", async () => {
    const other = h.molab.seedRun();
    await expect(h.call("molab_start_execution", { project: "P1", ...other })).rejects.toThrow(/no workflow is stored/);
    expect(posts(h)).toEqual([]);
  });

  it("cancels an attempt it started", async () => {
    await h.call("molab_start_execution", at);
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
    await h.call("molab_write_knowledge", { cls: "Hypothesis", name: "Sequence plan", body: "ABAB conducts like AABB.", host: "experiments/screen", sources: [`molab:experiment/${experiment}`], fields: { verdict: "open" } });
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
    // A Plan is @tack/lab's: created and grown by segments with lab_plan_*, never rewritten here.
    await expect(h.call("molab_write_knowledge", { cls: "Plan", name: "Plan", body: "# Plan", sources: ["https://doi.org/10.1/x"] } as never)).rejects.toThrow(/"cls" must be one of|lab_plan_create/);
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
