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
