/**
 * Research's molab executions bound to their sessions
 * (docs/specs/normalization.md, phase 4), and the reads the Research canvas makes.
 */
import { describe, expect, it } from "@rstest/core";
import { domainSpec, locatorOf, researchRequest, SessionExecutions, startedExecution, type SessionExecution } from "../../packages/research/src/index.ts";
import { MolabClient } from "../../packages/research/src/molab/client.ts";

class Table<V> {
  readonly map = new Map<string, V>();
  get(key: string) {
    return this.map.get(key);
  }
  entries() {
    return this.map.entries();
  }
  async put(key: string, value: V) {
    this.map.set(key, structuredClone(value));
  }
}

const attempt = (id: string, status: string, executor?: { backend: string; target: string }) => ({ id, runId: "R1", mode: "initial", status, createdAt: "2026-12-14T00:00:00Z", ...(executor && { executor }) });

function setup(table = new Table<SessionExecution>()) {
  const statuses = new Map<string, string>();
  const reads: string[] = [];
  const started: { spec: { kind: string; label: string; owner: string }; output: string[]; done: Promise<{ status: string; result?: string; detail?: string }> }[] = [];
  const service = new SessionExecutions({
    table,
    molab: {
      getRun: async (at) => { reads.push(`run ${at.run}`); return { id: at.run, name: at.run, path: "", projectId: at.project, experimentId: at.experiment }; },
      execution: async (_at, id) => { reads.push(`execution ${id}`); return attempt(id, statuses.get(id) ?? "running", { backend: "molq", target: "lavas" }); },
    },
    jobs: () => ({
      start(spec) {
        const output: string[] = [];
        const ran = spec.run({ append: (text) => void output.push(text), updateProgress: () => {} });
        started.push({ spec, output, done: ran.done });
        return `job-${started.length}`;
      },
    }),
    logger: { warn: () => {} },
  });
  return { service, statuses, started, table, reads };
}

const at = { project: "p1", experiment: "E1", run: "R1" };

/** A MolabClient over a route table: path → JSON body. */
function molab(routes: Record<string, unknown>, seen: string[] = []) {
  return new MolabClient({
    url: "http://molab",
    fetch: (async (input: string) => {
      const url = new URL(input);
      seen.push(url.pathname + url.search);
      const body = routes[url.pathname];
      return body === undefined ? Response.json({ detail: "not found" }, { status: 404 }) : Response.json(typeof body === "function" ? body(url) : body);
    }) as typeof fetch,
  });
}

describe("research executions in their sessions", () => {
  it("names its storage unit as DSH's storage allows", () => {
    expect((domainSpec() as { name: string }).name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("reads the execution a successful molab_start_execution returned, and ignores failures", () => {
    const execution = attempt("e01", "queued");
    expect(startedExecution({ isError: false, value: { text: "Started", meta: execution } })).toEqual(execution);
    expect(startedExecution({ isError: false, value: { text: "Started" }, meta: execution })).toEqual(execution);
    expect(startedExecution({ isError: false, value: { text: "Started", meta: { id: "e01" } } })).toBeUndefined();
    expect(startedExecution({ isError: true, content: [] })).toBeUndefined();
    expect(locatorOf({ project: "p1", experiment: "E1", run: "R1", target: "lavas" })).toEqual(at);
    expect(locatorOf({ project: "p1" })).toBeUndefined();
  });

  it("carries the execution as a research job in its session until molab says it ended", async () => {
    const t = setup();
    await t.service.started("session-1", at, attempt("e01", "queued", { backend: "molq", target: "lavas" }));
    // The same execution reported twice is one job.
    await t.service.started("session-1", at, attempt("e01", "queued"));
    expect(t.started.map((s) => s.spec)).toEqual([{ kind: "research", label: "E1/R1 e01 (lavas)", owner: "session-1", run: expect.any(Function) }]);
    await t.service.poll();
    t.statuses.set("e01", "succeeded");
    await t.service.poll();
    // The run is read before the execution, so molab reconciles a remote job first.
    expect(t.reads).toEqual(["run R1", "execution e01", "run R1", "execution e01"]);
    await expect(t.started[0]!.done).resolves.toMatchObject({ status: "completed", result: "p1/E1/R1 e01: succeeded" });
    expect(t.started[0]!.output.join("")).toContain("succeeded");
    const response = await researchRequest(t.service, new Request("http://x/api/tack/research?session=session-1"), molab({}));
    expect(await response.json()).toMatchObject({ executions: [{ id: "p1/E1/R1/e01", status: "succeeded", target: "lavas", sessionId: "session-1" }] });
  });

  it("says when an execution ran on the molab host instead of through molq, and carries unfinished ones after a restart", async () => {
    const first = setup();
    await first.service.started("session-2", at, attempt("e02", "running", { backend: "local", target: "local" }));
    expect(first.started[0]!.output.join("")).toContain("not through molq");
    const second = setup(first.table);
    await second.service.start(60_000);
    second.service.stop();
    expect(second.started.map((s) => s.spec.owner)).toEqual(["session-2"]);
  });
});

describe("Research canvas reads", () => {
  const path = "knowledges/demo.md";
  const routes = {
    "/api/workspace/context": { workspace: { id: "w", name: "Study", root: "." }, projects: [{ id: "p", name: "Polymer" }], focus: {} },
    "/api/knowledge/graph": { nodes: [{ relPath: path, name: "demo", cls: "Finding", excerpt: "omit" }], edges: [{ source: path, target: "molab:experiment/exp/run/run-a", kind: "ref", role: "derived_from" }] },
    "/api/knowledge": { notes: [{ relPath: path, name: "demo", cls: "Finding", excerpt: "omit" }] },
    "/api/knowledge/note": { relPath: path, name: "demo", cls: "Finding", body: "result", narrative: "result", relations: [], fields: { status: "open" } },
    "/api/workspace/runs": { runs: [{ id: "run-a", name: "sweep-03", projectId: "p", experimentId: "exp", executions: [{ executionId: "e02", status: "running" }] }] },
    "/api/projects/p/experiments/exp/runs/run-a/executions/e02/workflow": { status: "running", workflow: { task_configs: [{ task_id: "train", status: "running" }], links: [] } },
    "/api/projects/p/experiments/exp/runs/run-a/executions/e02/logs/run": { text: "step 1\n", nextOffset: 7, eof: false },
  };
  const get = async (query: string, seen?: string[]) => researchRequest(setup().service, new Request(`http://x/api/tack/research?${query}`), molab(routes, seen));

  it("projects the document graph and reads only documents the scope lists", async () => {
    const seen: string[] = [];
    expect(await (await get("graph")).json()).toEqual({
      scope: "Polymer",
      notes: [{ relPath: path, name: "demo", cls: "Finding" }],
      edges: [{ source: path, target: "molab:experiment/exp/run/run-a", kind: "ref", role: "derived_from" }],
    });
    expect((await get("note=../config", seen)).status).toBe(404);
    expect(seen.some((p) => p.startsWith("/api/knowledge/note"))).toBe(false);
    expect(await (await get(`note=${encodeURIComponent(path)}`)).json()).toEqual({ narrative: "result", relations: [], fields: { status: "open" }, cls: "Finding", name: "demo" });
  });

  it("reads journals and logs only for execution identities the scope lists", async () => {
    expect(await (await get("runs")).json()).toEqual({ executions: [expect.objectContaining({ project: "p", experiment: "exp", run: "run-a", runName: "sweep-03", execution: "e02", status: "running" })] });
    expect((await get("run=../other&execution=e02")).status).toBe(404);
    expect(await (await get("run=run-a&execution=e02")).json()).toMatchObject({ workflow: { task_configs: [{ task_id: "train", status: "running" }] } });
    expect(await (await get("run=run-a&execution=e02&stream=run&offset=0")).json()).toEqual({ text: "step 1\n", nextOffset: 7, eof: false });
    expect((await get("run=run-a&execution=e02&stream=../../")).status).toBe(400);
    expect((await get("run=run-a&execution=e02&stream=run&offset=-1")).status).toBe(400);
  });

  it("says molab is unreachable instead of answering empty", async () => {
    const response = await researchRequest(setup().service, new Request("http://x/api/tack/research?graph"), molab({}));
    expect(response.status).toBe(502);
  });
});
