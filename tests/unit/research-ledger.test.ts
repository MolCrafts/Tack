/** The research ledger: what ends an execution, what it is known by, and who writes it. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runOfRef } from "../../packages/research/client/reference.ts";
import { type SessionContext, bindSessions } from "../../packages/research/src/session/api.ts";
import { KEPT, keyOf, type SessionExecution, SessionExecutions } from "../../packages/research/src/session/executions.ts";
import { MolabClient, MolabError } from "../../packages/research/src/molab/client.ts";
import { assetIdOf, canonicalRef, executionRef, experimentRef, isAssetRef, parseRef, projectRef, runRef } from "../../packages/research/src/molab/refs.ts";
import { ref } from "../../packages/lab/src/protocol.ts";
import { startFakeMolab } from "../fake-molab.ts";

class Table<V> {
  readonly map = new Map<string, V>();
  get = (key: string) => this.map.get(key);
  entries = () => this.map.entries();
  put = async (key: string, value: V) => void this.map.set(key, value);
  delete = async (key: string) => this.map.delete(key);
}

const attempt = (id: string, status: string) => ({ id, runId: "R1", mode: "initial", status, createdAt: "2026-12-14T00:00:00Z" });
const at = { project: "p1", experiment: "E1", run: "R1" };

function setup(options: { ensure?: () => Promise<boolean>; table?: Table<SessionExecution> } = {}) {
  const table = options.table ?? new Table<SessionExecution>();
  const world = { status: "running" as string | Error, scope: { id: "s1", name: "Polymer" }, url: "http://a" };
  const ended: Promise<{ status: string; detail?: string }>[] = [];
  const warnings: string[] = [];
  const service = new SessionExecutions({
    table,
    molab: {
      get url() { return world.url; },
      scope: async () => world.scope,
      // As molab: "-" and names find the run, the answer has the ids.
      getRun: async () => ({ id: "R1", name: "r", path: "", projectId: "p1", experimentId: "E1" }),
      execution: async (_at: unknown, id: string) => {
        if (world.status instanceof Error) throw world.status;
        return attempt(id, world.status);
      },
    },
    jobs: () => ({ start: (spec) => `job-${ended.push(spec.run({ append: () => {}, updateProgress: () => {} }).done)}` }),
    ...(options.ensure && { ensureSession: options.ensure }),
    logger: { warn: (message) => warnings.push(message) },
  });
  return { service, table, world, ended, warnings };
}

describe("how an execution ends", () => {
  it("a stopped one is over, and a state Tack does not know is followed on and said once", async () => {
    const t = setup();
    const job = await t.service.started("s", at, attempt("e01", "running"));
    t.world.status = "migrating";
    await t.service.poll();
    await t.service.poll();
    expect(t.warnings).toEqual([expect.stringContaining("migrating")]);
    t.world.status = "stopped";
    await t.service.poll();
    expect(t.table.get(keyOf(job.id))).toMatchObject({ status: "stopped", finishedAt: expect.any(String) });
    expect((await t.ended[0]!).status).toBe("killed");
  });

  it("one molab has no record of is lost, with the scope it was started in; one it cannot answer for is not", async () => {
    const t = setup();
    const job = await t.service.started("s", at, attempt("e01", "running"));
    expect(job.scope).toEqual({ server: "http://a", id: "s1", name: "Polymer" });
    for (const status of [0, 502, 401]) {
      t.world.status = new MolabError(status, "no", "GET");
      await t.service.poll();
    }
    expect(t.table.get(keyOf(job.id))!.status).toBe("running");
    t.world.status = new MolabError(404, "run not found", "GET");
    t.world.scope = { id: "s2", name: "Glass" };
    await t.service.poll();
    expect(t.table.get(keyOf(job.id))!.status).toBe("lost");
    expect(await t.ended[0]!).toMatchObject({ status: "failed", detail: expect.stringContaining("started in Polymer at http://a, and molab now serves Glass") });
  });

  it("while its session opened, it is not carried as if it went on", async () => {
    let open!: (yes: boolean) => void;
    const table = new Table<SessionExecution>();
    const t = setup({ table, ensure: () => new Promise((next) => (open = next)) });
    const starting = t.service.started("s", at, attempt("e01", "running"));
    while (open === undefined) await new Promise((next) => setTimeout(next, 1));
    t.world.status = "succeeded";
    await t.service.poll();
    open(true);
    await starting;
    expect(t.ended).toEqual([]);
  });
});

describe("the ledger", () => {
  it("has one entry however the call named the run", async () => {
    const t = setup();
    for (const project of ["p1", "-", "Polymer"]) await t.service.started("s", { ...at, project, experiment: project === "p1" ? "E1" : "pilot" }, attempt("e01", "running"));
    expect(t.service.list().map((job) => job.id)).toEqual(["p1/E1/R1/e01"]);
    expect(t.ended).toHaveLength(1);
  });

  it("keeps the last finished executions and every unfinished one", async () => {
    const table = new Table<SessionExecution>();
    const add = (n: number, status: string) => table.put(keyOf(`x/${n}`), { ...at, id: `x/${n}`, execution: "e", sessionId: "s", status, startedAt: new Date(n * 1000).toISOString(), updatedAt: "" });
    await add(0, "running");
    for (let n = 1; n <= KEPT; n += 1) await add(n, "succeeded");
    const t = setup({ table });
    t.world.status = "failed";
    await t.service.started("s", at, attempt("e01", "running"));
    await t.service.poll();
    expect(table.map.size).toBe(KEPT + 1);
    expect([table.get(keyOf("x/0"))?.status, table.get(keyOf("x/1")), table.get(keyOf("x/2"))?.status]).toEqual(["running", undefined, "succeeded"]);
  });

  /** Two processes over one directory, each with DSH's per-record files and its own memory. */
  it("a headless run and the web host write it without erasing each other; only the web host follows the other's", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-research-"));
    const earlier: SessionExecution = { ...at, id: "p1/E1/R1/e07", execution: "e07", sessionId: "old", status: "running", startedAt: "2026-12-01T00:00:00Z", updatedAt: "" };
    const host = async (webApp: boolean) => {
      const asked: string[] = [];
      const undo: (() => unknown)[] = [];
      let hook!: (exec: object, result: unknown, next: () => Promise<unknown>) => Promise<unknown>;
      const ctx = {
        storageDomain: {
          open: async (spec: { name: string; layout: string }) => {
            const memory = new Table<SessionExecution>();
            if (spec.name === "research") memory.map.set(earlier.id, earlier);
            else {
              expect(spec.layout).toBe("per-record");
              for (const file of readdirSync(dir)) memory.map.set(file.slice(0, -5), JSON.parse(readFileSync(join(dir, file), "utf8")) as SessionExecution);
            }
            const put = async (key: string, value: SessionExecution) => {
              expect(key).toMatch(/^[a-zA-Z0-9_-]+$/);
              writeFileSync(join(dir, `${key}.json`), JSON.stringify(value));
              memory.map.set(key, value);
            };
            return { table: () => ({ get: memory.get, entries: memory.entries, delete: memory.delete, put }), close: async () => {} };
          },
        },
        get: () => undefined,
        on: (_event: string, listener: typeof hook) => (hook = listener),
        effect: (execute: () => () => unknown) => undo.push(execute()),
        inject: (names: string[], callback: (ctx: unknown) => void) => { if (webApp && names[0] === "webApp") callback(ctx); },
        logger: { warn: () => {} },
      };
      const molab = {
        url: "http://a",
        scope: async () => ({ id: "s1", name: "x" }),
        getRun: async () => ({ id: "R1", projectId: "p1", experimentId: "E1" }),
        execution: async (_at: unknown, id: string) => (asked.push(id), attempt(id, "running")),
      };
      await bindSessions(ctx as unknown as SessionContext, molab as unknown as MolabClient, 20);
      const start = (id: string) => hook({ name: "molab_start_execution", arguments: at, agent: { session: { id: "s" } } }, { value: { meta: attempt(id, "running") } }, async () => undefined);
      return { asked, start, close: async () => { for (const run of undo) await run(); } };
    };
    const web = await host(true);
    const headless = await host(false);
    await headless.start("e01");
    await web.start("e02");
    await new Promise((next) => setTimeout(next, 150));
    await Promise.all([web.close(), headless.close()]);
    const onDisk = readdirSync(dir).map((file) => (JSON.parse(readFileSync(join(dir, file), "utf8")) as SessionExecution).execution).sort();
    // The one from the earlier single file was taken over too.
    expect(onDisk).toEqual(["e01", "e02", "e07"]);
    expect(new Set(headless.asked)).toEqual(new Set(["e01"]));
    expect(new Set(web.asked)).toEqual(new Set(["e02", "e07"]));
  });
});

describe("molab refs", () => {
  // The kinds are what molab's own parse_ref answers for each.
  const table = JSON.parse(readFileSync(new URL("./lab-refs.json", import.meta.url), "utf8")) as { ref: string; kind: string | null; was?: string }[];

  it("are built alike by research and by lab, in molab's grammar", () => {
    const built = {
      project: [projectRef("P1"), ref({ project: "P1" })],
      experiment: [experimentRef("E1"), ref({ experiment: "E1" })],
      run: [runRef("E1", "R1"), ref({ experiment: "E1", run: "R1" })],
      execution: [executionRef("E1", "R1", "e01"), ref({ experiment: "E1", run: "R1", execution: "e01" })],
      asset: ["molab:asset/A1", ref({ asset: "A1" })],
    };
    for (const [kind, refs] of Object.entries(built)) for (const made of refs) expect(table.find((row) => row.ref === made)?.kind).toBe(kind);
  });

  it("are read as molab reads them, and those Tack once wrote with the project in front as what they meant", () => {
    for (const row of table) {
      const read = () => (isAssetRef(row.ref) ? { asset: assetIdOf(row.ref) } : parseRef(row.ref));
      if (row.kind !== null) expect(Object.keys(read()).at(-1)).toBe(row.kind);
      else if (row.was !== undefined) expect([canonicalRef(row.ref), parseRef(row.ref)]).toEqual([row.was, parseRef(row.was)]);
      else expect(read).toThrow();
    }
    expect(["molab:experiment/E/run/R", "molab:project/P/experiment/E/run/R", "molab:project/P/experiment/E/run/R/execution/e01", "molab:project/P"].map(runOfRef)).toEqual(["R", "R", "R", undefined]);
  });
});

it("follows an attempt of the fake molab until it is stopped", async () => {
  const fake = await startFakeMolab();
  try {
    const { experiment, run } = fake.seedRun({ seed: 1 });
    const molab = new MolabClient({ url: fake.url });
    const where = { project: "-", experiment, run };
    const service = new SessionExecutions({ table: new Table<SessionExecution>(), molab, jobs: () => undefined, logger: { warn: () => {} } });
    const job = await service.started("s", where, await molab.createExecution(where, { requestedBy: "t" }));
    expect(job.project).not.toBe("-");
    fake.settle(run, job.execution, "stopped");
    await service.poll();
    expect(service.list()[0]!.status).toBe("stopped");
  } finally {
    await fake.close();
  }
});
