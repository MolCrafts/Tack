/**
 * Research's molab executions bound to their sessions
 * (docs/specs/normalization.md, phase 4).
 */
import { describe, expect, it } from "@rstest/core";
import { domainSpec, locatorOf, MolabReader, researchRequest, ResearchJobs, startedExecution, type ResearchJob } from "../../packages/research-jobs/src/index.ts";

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

function setup(table = new Table<ResearchJob>()) {
  const statuses = new Map<string, string>();
  const started: { spec: { kind: string; label: string; owner: string }; output: string[]; done: Promise<{ status: string; result?: string; detail?: string }> }[] = [];
  const service = new ResearchJobs({
    table,
    molab: { execution: async (_at, id) => ({ id, status: statuses.get(id) ?? "running", executor: { backend: "molq", target: "lavas" } }) },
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
  return { service, statuses, started, table };
}

const at = { project: "p1", experiment: "E1", run: "R1" };

describe("research executions in their sessions", () => {
  it("names its storage unit as DSH's storage allows", () => {
    expect((domainSpec() as { name: string }).name).toMatch(/^[a-z][a-z0-9_]*$/);
  });

  it("reads the execution a successful molab_start_execution returned, and ignores failures", () => {
    const execution = { id: "e01", runId: "R1", status: "queued" };
    expect(startedExecution({ isError: false, value: { text: "Started", meta: execution } })).toEqual(execution);
    expect(startedExecution({ isError: false, value: { text: "Started" }, meta: execution })).toEqual(execution);
    expect(startedExecution({ isError: true, content: [] })).toBeUndefined();
    expect(locatorOf({ project: "p1", experiment: "E1", run: "R1", target: "lavas" })).toEqual(at);
    expect(locatorOf({ project: "p1" })).toBeUndefined();
  });

  it("carries the execution as a research job in its session until molab says it ended", async () => {
    const t = setup();
    await t.service.started("session-1", at, { id: "e01", status: "queued", executor: { backend: "molq", target: "lavas" } });
    // The same execution reported twice is one job.
    await t.service.started("session-1", at, { id: "e01", status: "queued" });
    expect(t.started.map((s) => s.spec)).toEqual([{ kind: "research", label: "E1/R1 e01 (lavas)", owner: "session-1", run: expect.any(Function) }]);
    await t.service.poll();
    t.statuses.set("e01", "succeeded");
    await t.service.poll();
    await expect(t.started[0]!.done).resolves.toMatchObject({ status: "completed", result: "p1/E1/R1 e01: succeeded" });
    expect(t.started[0]!.output.join("")).toContain("succeeded");
    const response = await researchRequest(t.service, new Request("http://x/api/tack/research?session=session-1"));
    expect(await response.json()).toMatchObject({ executions: [{ id: "p1/E1/R1/e01", status: "succeeded", target: "lavas", sessionId: "session-1" }] });
  });

  it("says when an execution ran on the molab host instead of through molq, and carries unfinished ones after a restart", async () => {
    const first = setup();
    await first.service.started("session-2", at, { id: "e02", status: "running", executor: { backend: "local", target: "local" } });
    expect(first.started[0]!.output.join("")).toContain("not through molq");
    const second = setup(first.table);
    await second.service.start(60_000);
    second.service.stop();
    expect(second.started.map((s) => s.spec.owner)).toEqual(["session-2"]);
  });

  it("asks molab for the run before the execution, with the token", async () => {
    const calls: { url: string; auth?: string }[] = [];
    const reader = new MolabReader(
      () => ({ url: "http://molab:1/", token: "t0k" }),
      (async (url: string, init: { headers: Record<string, string> }) => {
        calls.push({ url, auth: init.headers.authorization });
        return new Response(JSON.stringify(url.endsWith("/executions/e01") ? { id: "e01", status: "running" } : { id: "R1" }));
      }) as never,
    );
    expect(await reader.execution(at, "e01")).toMatchObject({ status: "running" });
    expect(calls.map((c) => c.url)).toEqual(["http://molab:1/api/projects/p1/experiments/E1/runs/R1", "http://molab:1/api/projects/p1/experiments/E1/runs/R1/executions/e01"]);
    expect(calls[0]!.auth).toBe("Bearer t0k");
  });
});

describe("Research sidebar documents", () => {
  it("keeps reports visible with an empty session ledger and restricts reads to listed notes", async () => {
    const { service } = setup();
    const path = "knowledges/demo.md";
    const calls: string[] = [];
    const reader = new MolabReader(() => ({ url: "http://molab" }), async (input) => {
      const url = new URL(String(input));
      calls.push(url.pathname);
      if (url.pathname === "/api/knowledge/graph") return Response.json({
        nodes: [{ relPath: path, name: "demo", excerpt: "omit" }],
        edges: [{ source: path, target: "molab:run/123", kind: "ref", role: "derived_from" }],
      });
      if (url.pathname === "/api/knowledge") return Response.json({ notes: [{ relPath: path, title: "Pilot", excerpt: "omit" }] });
      expect(url.searchParams.get("path")).toBe(path);
      return Response.json({ relPath: path, body: "result", fields: { status: "open" } });
    });
    const get = (query: string) => researchRequest(service, new Request("http://x/api/tack/research?notes=1" + query), reader);
    expect(await (await get("")).json()).toEqual({ notes: [{ relPath: path, title: "Pilot" }] });
    expect(await (await get("&graph=1")).json()).toEqual({
      notes: [{ relPath: path, name: "demo" }],
      edges: [{ source: path, target: "molab:run/123", kind: "ref", role: "derived_from" }],
    });
    expect((await get("&path=../config")).status).toBe(404);
    expect(await (await get("&path=" + encodeURIComponent(path))).json()).toEqual({ body: "result", fields: { status: "open" } });
    expect(calls.filter((p) => p.endsWith("/note"))).toHaveLength(1);
  });
});

it("reads journals only for execution identities in the configured workspace", async () => {
  const { service } = setup();
  const paths: string[] = [];
  const reader = new MolabReader(() => ({ url: "http://molab" }), async input => {
    const path = new URL(String(input)).pathname;
    paths.push(path);
    if (path === "/api/workspace/runs") return Response.json({ runs: [{
      id: "run-a", experimentId: "exp", projectId: "p", executions: [{ executionId: "e02", status: "running" }],
    }] });
    if (path.endsWith("/outputs")) return Response.json({ assets: [
      { projectId: "p", runId: "run-a", executionId: "e02", title: "kept" },
      { projectId: "p", runId: "run-a", executionId: "e01", title: "wrong execution" },
    ] });
    return Response.json({ workflow: { task_configs: [{ task_id: "train" }], links: [] } });
  });
  const get = (run: string) => researchRequest(service, new Request("http://x/api/tack/research?workflow=1&execution=e02&run="+run), reader);
  expect((await get("../other")).status).toBe(404);
  expect(await (await get("run-a")).json()).toMatchObject({ workflow: { task_configs: [{ task_id: "train" }] } });
  expect(paths).toEqual(["/api/workspace/runs", "/api/workspace/runs", "/api/projects/p/experiments/exp/runs/run-a/executions/e02/workflow"]);
  expect((await get("run-a&stream=../../")).status).toBe(400);
  expect(await (await get("run-a&stream=assets")).json()).toEqual({ assets: [{ title: "kept" }] });
});
