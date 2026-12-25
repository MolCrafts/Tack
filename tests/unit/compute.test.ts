/**
 * @tack/compute without a runtime: the ledger and watcher against a stand-in
 * molq, each job carried in its session as a DSH job, the HTTP API, and
 * `tack compute` (register into molq's registry; submit bound to a session).
 */
import { describe, expect, it } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpec, ComputeService, loadConfig, MemoryTable, Molq, parseReply, runForeground, stateOf, type ComputeJob } from "../../packages/compute/src/index.ts";
import { run as computeCommand } from "../../packages/compute/src/command.ts";
import type { MolqRunner } from "../../packages/compute/src/molq.ts";
import { computeRequest } from "../../packages/compute/src/web.ts";

function home(config: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tack-compute-"));
  writeFileSync(join(dir, "compute.json"), JSON.stringify({ cluster: "lavas", defaultImage: "img@sha256:1", runRoot: join(dir, "runs"), ...config }));
  return dir;
}

/** A stand-in molq: records calls, answers submit/status/cancel. */
function fakeMolq(states: string[] = ["running", "succeeded"]) {
  const calls: string[][] = [];
  let polls = 0;
  const runner: MolqRunner = async (_config, args) => {
    calls.push([...args]);
    if (args[0] === "job" && args[1] === "submit") return { ok: true, result: { outcome: "accepted", ref: { run_id: "r1", native_id: "sb-1" }, snapshot: { state: "queued", raw_state: "SANDBOX_STATE_PENDING" } } };
    if (args[0] === "job" && args[1] === "status") {
      const state = states[Math.min(polls++, states.length - 1)]!;
      return { ok: true, result: { snapshots: [{ state, raw_state: state.toUpperCase(), terminal: state === "succeeded" || state === "failed", exit_code: state === "succeeded" ? 0 : null }] } };
    }
    if (args[0] === "job" && args[1] === "cancel") return { ok: true, result: {} };
    if (args[0] === "cluster" && args[1] === "get") return args[2] === "lavas" ? { ok: true, result: { name: "lavas", revision: 4 } } : { ok: false, error: { message: "unknown cluster" } };
    if (args[0] === "cluster") return { ok: true, result: { revision: 5 } };
    return { ok: false, error: { message: `unexpected ${args.join(" ")}` } };
  };
  return { runner, calls };
}

/** A stand-in DSH job registry: keeps each job's hooks and output. */
function fakeJobs() {
  const started: { label: string; owner: unknown; output: string[]; progress: string[]; hooks: { cancel(reason?: string): void; done: Promise<{ status: string; detail?: string; result?: string }> } }[] = [];
  return {
    started,
    start(spec: { label: string; owner?: unknown; run(job: { id: string; append(text: string): void; updateProgress(line: string): void }): (typeof started)[number]["hooks"] }) {
      const output: string[] = [], progress: string[] = [];
      const hooks = spec.run({ id: `compute-${started.length + 1}`, append: (text) => output.push(text), updateProgress: (line) => progress.push(line) });
      started.push({ label: spec.label, owner: spec.owner, output, progress, hooks });
      return `compute-${started.length}`;
    },
  };
}

function service(dir: string, molq = fakeMolq(), jobs = fakeJobs(), live = true) {
  const config = () => loadConfig({}, { TACK_HOME: dir });
  const table = new MemoryTable<ComputeJob>();
  const warnings: string[] = [];
  const svc = new ComputeService({ config, molq: new Molq(config, molq.runner), table, jobs: () => jobs, ensureSession: async () => live, logger: { warn: (m) => warnings.push(m) } });
  return { svc, table, molq, jobs, warnings };
}

import { errorText } from "../../packages/compute/src/service.ts";

describe("compute ledger and watcher", () => {
  it("submits through molq to the one cluster, records the job in its session and carries it as a DSH job until molq says it ended", async () => {
    const dir = home();
    const t = service(dir);
    const job = await t.svc.submit({ label: "smoke", sessionId: "session-a", plugin: "agent", argv: ["nvidia-smi"], gpus: 1 });
    expect(job).toMatchObject({ state: "queued", cluster: "lavas", sessionId: "session-a", ref: { run_id: "r1" }, dshJobId: "compute-1" });
    expect(t.molq.calls[0]!.slice(0, 5)).toEqual(["job", "submit", "lavas", "--project-root", join(dir, "runs", job.id)]);
    const spec = JSON.parse(readFileSync(t.molq.calls[0]![6]!.slice(1), "utf8")) as { execution: { container: { image: string } }; resources: { accelerators: unknown[] } };
    expect(spec.execution.container.image).toBe("img@sha256:1");
    expect(spec.resources.accelerators).toEqual([{ kind: "gpu", quantity: 1, scope: "per_node" }]);
    expect(t.jobs.started[0]).toMatchObject({ owner: "session-a", label: "smoke (lavas)" });
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("running");
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("completed");
    const outcome = await t.jobs.started[0]!.hooks.done;
    expect(outcome.status).toBe("completed");
    expect(outcome.result).toContain(`results: ${join(dir, "runs", job.id, ".molq", "jobs", "r1")}`);
    expect(t.jobs.started[0]!.progress).toEqual(["queued", "running", "completed"]);
    // molq serves no logs here: the staged stdout is read instead.
    mkdirSync(join(dir, "runs", job.id, ".molq", "jobs", "r1"), { recursive: true });
    writeFileSync(join(dir, "runs", job.id, ".molq", "jobs", "r1", "stdout"), "GPU 0: A100\n");
    expect(await t.svc.logs(job.id)).toBe("GPU 0: A100\n");
  });

  it("returns the same job for the same request key, and records a refused submit as failed", async () => {
    const t = service(home());
    const a = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "k1" });
    const b = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "k1" });
    expect(b.id).toBe(a.id);
    expect(t.molq.calls.filter((c) => c[1] === "submit")).toHaveLength(1);
    const refusing: MolqRunner = async () => ({ ok: false, error: { message: "image not pinned" } });
    const r = service(home(), { runner: refusing, calls: [] });
    const failed = await r.svc.submit({ label: "y", sessionId: "s", plugin: "cli", argv: ["true"] });
    expect(failed).toMatchObject({ state: "failed", error: "image not pinned" });
    expect(r.jobs.started).toHaveLength(0);
  });

  it("cancels through molq, settles the DSH job killed, and refuses without a cluster", async () => {
    const t = service(home());
    const job = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    expect((await t.svc.cancel(job.id)).state).toBe("cancelled");
    expect(t.molq.calls.at(-1)!.slice(0, 2)).toEqual(["job", "cancel"]);
    expect((await t.jobs.started[0]!.hooks.done).status).toBe("killed");
    const bare = service(home({ cluster: undefined }));
    await expect(bare.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] })).rejects.toThrow(/tack compute register/);
  });

  it("holds jobs above maxLive in its own queue and submits the oldest when one ends", async () => {
    const t = service(home({ maxLive: { lavas: 2 } }), fakeMolq(["succeeded"]));
    const sent = () => t.molq.calls.filter((call) => call[1] === "submit").length;
    // Asked for at the same moment, as many workers do.
    const jobs = await Promise.all(["a", "b", "c", "d", "e"].map((label) => t.svc.submit({ label, sessionId: "s", plugin: "agent", argv: ["true"] })));
    expect(sent()).toBe(2);
    expect(jobs.map((job) => job.ref !== undefined)).toEqual([true, true, false, false, false]);
    expect(jobs[2]).toMatchObject({ state: "queued", rawState: "waiting in Tack: 2 jobs at once on lavas" });
    // A waiting job can be cancelled; molq never hears of it.
    await t.svc.cancel(jobs[2]!.id);
    expect(t.molq.calls.some((call) => call[1] === "cancel")).toBe(false);
    await t.svc.poll();
    await new Promise((next) => setTimeout(next, 20));
    expect(sent()).toBe(4);
    expect(["d", "e"].map((label) => t.svc.list().find((job) => job.label === label)?.ref)).toEqual([{ run_id: "r1", native_id: "sb-1" }, { run_id: "r1", native_id: "sb-1" }]);
    // No limit named: everything goes out.
    const free = service(home());
    await Promise.all(["a", "b", "c"].map((label) => free.svc.submit({ label, sessionId: "s", plugin: "agent", argv: ["true"] })));
    expect(free.molq.calls.filter((call) => call[1] === "submit")).toHaveLength(3);
  });

  it("carries unfinished jobs again after a restart, and none whose session cannot be resumed", async () => {
    const dir = home();
    const first = service(dir);
    await first.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    const jobs = fakeJobs();
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const again = new ComputeService({ config: () => ({ ...config(), pollMs: 3_600_000 }), molq: new Molq(config, fakeMolq(["running"]).runner), table: first.table, jobs: () => jobs, ensureSession: async () => true, logger: { warn: () => {} } });
    await again.start();
    again.stop();
    expect(jobs.started.map((j) => j.owner)).toEqual(["s"]);
    const gone = fakeJobs();
    const orphan = new ComputeService({ config, molq: new Molq(config, fakeMolq().runner), table: first.table, jobs: () => gone, ensureSession: async () => false, logger: { warn: () => {} } });
    await orphan.carry(orphan.list()[0]!);
    expect(gone.started).toHaveLength(0);
  });

  it("maps molq's states and parses its replies", () => {
    expect(["succeeded", "failed", "cancelled", "running", "queued", "lost"].map((state) => stateOf({ state }))).toEqual(["completed", "failed", "cancelled", "running", "queued", "lost"]);
    expect(stateOf({ state: "weird", terminal: true })).toBe("failed");
    expect(parseReply('noise\n{"id":1,"result":{"a":1}}')).toEqual({ ok: true, result: { a: 1 } });
    expect(parseReply('{"error":{"message":"m","data":{"kind":"K","message":"detail"}}}')).toEqual({ ok: false, error: { kind: "K", message: "detail" } });
    expect(() => buildSpec({}, "img")).toThrow(/argv/);
    expect(() => buildSpec({ argv: ["x"] }, undefined)).toThrow(/image/);
  });
});

describe("deleting jobs", () => {
  it("drops finished jobs by id or by session, keeps live ones, and serves it over the API", async () => {
    const t = service(home(), fakeMolq(["running"]));
    const a = await t.svc.submit({ label: "a", sessionId: "s1", plugin: "cli", argv: ["true"] });
    const b = await t.svc.submit({ label: "b", sessionId: "s1", plugin: "cli", argv: ["true"] });
    const c = await t.svc.submit({ label: "c", sessionId: "s2", plugin: "cli", argv: ["true"] });
    await t.svc.cancel(a.id);
    await t.svc.cancel(c.id);
    expect(await t.svc.delete({ sessionId: "s1" })).toEqual({ deleted: [a.id], refused: [{ id: b.id, reason: "queued: cancel it first" }] });
    expect(await t.svc.delete({ ids: [c.id, "c-none"] })).toEqual({ deleted: [c.id], refused: [{ id: "c-none", reason: "no such job" }] });
    expect(t.svc.list().map((job) => job.label)).toEqual(["b"]);
    await expect(t.svc.delete({})).rejects.toThrow(/name the jobs/);
    const call = (body: unknown) => computeRequest(t.svc, () => undefined, new Request("http://h/api/tack/compute", { method: "POST", body: JSON.stringify(body) }));
    expect((await call({ action: "delete" })).status).toBe(400);
    await t.svc.cancel(b.id);
    expect(await (await call({ action: "delete", jobs: [b.id] })).json()).toEqual({ deleted: [b.id], refused: [] });
  });
});

describe("compute API", () => {
  it("submits for a named session or opens one in a workspace, and lists by session", async () => {
    const t = service(home());
    const opened: string[] = [];
    const root = mkdtempSync(join(tmpdir(), "compute-ws-"));
    const services: Record<string, unknown> = {
      sessionController: {
        resolveAgent: async (id: string) => ({ agent: { session: { id } } }),
        create: async (request: { sessionId: string }) => { opened.push(request.sessionId); return request; },
        rename: async () => {},
      },
      workspaceRegistry: { list: () => [], create: async (path: string) => ({ id: "ws", path }) },
      agentPresets: { resolve: async () => ({ id: "default" }) },
    };
    const call = (body: unknown) => computeRequest(t.svc, (name) => services[name], new Request("http://h/api/tack/compute", { method: "POST", body: JSON.stringify(body) }));
    const named = await (await call({ action: "submit", label: "a", session: "session-1", argv: ["true"] })).json() as { job: ComputeJob };
    expect(named.job.sessionId).toBe("session-1");
    const fresh = await (await call({ action: "submit", label: "b", workspace: root, argv: ["true"] })).json() as { job: ComputeJob };
    expect(opened).toEqual([fresh.job.sessionId]);
    expect((await call({ action: "submit", label: "c", argv: ["true"] })).status).toBe(400);
    const listed = await (await computeRequest(t.svc, () => undefined, new Request("http://h/api/tack/compute?session=session-1"))).json() as { jobs: ComputeJob[] };
    expect(listed.jobs.map((job) => job.label)).toEqual(["a"]);
  });
});

describe("tack compute", () => {
  function web() {
    const posts: Record<string, unknown>[] = [];
    const fetch = (async (input: string | URL, init?: RequestInit) => {
      if (init?.method === "POST") {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        posts.push(body);
        return Response.json({ job: { id: "c-1", label: body.label, state: "queued", cluster: "lavas", sessionId: body.session ?? "session-new", projectRoot: "/r", ref: { run_id: "r1" } } });
      }
      return Response.json({ jobs: [] });
    }) as typeof globalThis.fetch;
    return { fetch, posts };
  }

  it("registers the cluster in molq once (updating it when it exists) and makes it Tack's", async () => {
    const dir = home({ cluster: undefined });
    const definition = join(dir, "lavas.json");
    writeFileSync(definition, JSON.stringify({ name: "lavas", scheduler: "external" }));
    const molq = fakeMolq();
    const out: string[] = [];
    const previous = process.env.TACK_HOME;
    process.env.TACK_HOME = dir;
    try {
      expect(await computeCommand(["register", "--definition", definition], { home: dir, out: (t) => out.push(t), err: () => {} }, { molq: molq.runner })).toBe(0);
    } finally {
      if (previous === undefined) delete process.env.TACK_HOME;
      else process.env.TACK_HOME = previous;
    }
    expect(molq.calls.map((c) => c.slice(0, 3).join(" "))).toEqual(["cluster get lavas", "cluster update lavas"]);
    expect(molq.calls[1]!.slice(-2)).toEqual(["--revision", "4"]);
    expect(JSON.parse(readFileSync(join(dir, "compute.json"), "utf8"))).toMatchObject({ cluster: "lavas", definition });
    expect(out.join("")).toContain("updated lavas");
  });

  it("submits for $TACK_SESSION_ID (a worker's session), else opens a session in the current directory", async () => {
    const dir = home();
    writeFileSync(join(dir, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "c" } } }));
    const { fetch, posts } = web();
    const ctx = { home: dir, out: () => {}, err: () => {} };
    const deps = { fetch, cwd: dir, sleep: async () => {}, startWeb: async () => { throw new Error("no"); } };
    expect(await computeCommand(["submit", "--label", "smoke", "--gpus", "1", "--mount", "/data:/in", "--", "nvidia-smi", "-L"], ctx, { ...deps, env: { TACK_SESSION_ID: "session-w" } })).toBe(0);
    expect(posts[0]).toMatchObject({ action: "submit", label: "smoke", session: "session-w", argv: ["nvidia-smi", "-L"], gpus: 1, mounts: [{ source: "/data", target: "/in" }], plugin: "worker" });
    expect(await computeCommand(["submit", "--label", "x", "--", "true"], ctx, { ...deps, env: {} })).toBe(0);
    expect(posts[1]).toMatchObject({ workspace: dir, plugin: "cli" });
    expect(posts[1]!.session).toBeUndefined();
    expect(await computeCommand(["submit", "--label", "x"], ctx, { ...deps, env: {} })).toBe(1);
  });

  it("deletes jobs by id or by --session, and needs one of them", async () => {
    const dir = home();
    writeFileSync(join(dir, "agent-auth.json"), JSON.stringify({ default: "http://w:1", origins: { "http://w:1": { cookie: "c" } } }));
    const posts: Record<string, unknown>[] = [];
    const fetch = (async (_input: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return Response.json({ jobs: [] });
      posts.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return Response.json({ deleted: ["c-1"], refused: [] });
    }) as typeof globalThis.fetch;
    const out: string[] = [];
    const ctx = { home: dir, out: (t: string) => out.push(t), err: () => {} };
    const deps = { fetch, cwd: dir, sleep: async () => {}, startWeb: async () => { throw new Error("no"); }, env: {} };
    expect(await computeCommand(["delete", "c-1", "c-2"], ctx, deps)).toBe(0);
    expect(await computeCommand(["delete", "--session", "session-x"], ctx, deps)).toBe(0);
    expect(posts).toEqual([{ action: "delete", jobs: ["c-1", "c-2"] }, { action: "delete", session: "session-x" }]);
    expect(out[0]).toContain("deleted 1 job: c-1");
    expect(await computeCommand(["delete"], ctx, deps)).toBe(1);
  });
});

describe("molq errors in the ledger", () => {
  it("keeps the platform's own reason next to molq's message", () => {
    expect(errorText({ message: "Lavas CreateSandboxTemplate failed after dispatch", kind: "OUTCOME_UNKNOWN", context: { msg: "failed to list mountpoints" } })).toBe(
      'Lavas CreateSandboxTemplate failed after dispatch {"kind":"OUTCOME_UNKNOWN","context":{"msg":"failed to list mountpoints"}}',
    );
    expect(errorText({ message: "Lavas whoami failed" })).toBe("Lavas whoami failed");
    expect(errorText(undefined)).toBeUndefined();
  });
});

describe("a machine without images", () => {
  const testbox = { clusters: { testbox: { definition: "/d/testbox.json", scheduler: "shell" } } };

  it("is added beside the default cluster and takes jobs by name, without an image", async () => {
    const dir = home();
    const definition = join(dir, "testbox.json");
    writeFileSync(definition, JSON.stringify({ name: "testbox", scheduler: "shell" }));
    process.env.TACK_HOME = dir;
    try {
      let said = "";
      expect(await computeCommand(["register", "--extra", "--definition", definition], { out: (t: string) => (said += t), err: (t: string) => (said += t) } as never, { molq: fakeMolq().runner })).toBe(0);
      expect(said).toContain("--cluster testbox");
    } finally {
      delete process.env.TACK_HOME;
    }
    expect(loadConfig({}, { TACK_HOME: dir })).toMatchObject({ cluster: "lavas", clusters: { testbox: { definition, scheduler: "shell" } } });
    const t = service(dir);
    await t.svc.submit({ label: "build", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "testbox", cwd: "/w", cpus: 8 });
    expect(t.molq.calls[0]![2]).toBe("testbox");
    const spec = JSON.parse(readFileSync(t.molq.calls[0]![6]!.slice(1), "utf8")) as { execution: Record<string, unknown> };
    expect(spec.execution).toMatchObject({ cwd: "/w", env: {} });
    expect(spec.execution).not.toHaveProperty("container");
    await expect(t.svc.submit({ label: "x", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "nowhere" })).rejects.toThrow("no cluster nowhere");
    await expect(t.svc.submit({ label: "x", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "testbox", image: "i@sha256:1" })).rejects.toThrow("no image");
  });

  it("runs a command in the foreground: output as it comes, its exit code, its stdin, and nothing left behind", async () => {
    const dir = home(testbox);
    const states = ["queued", "running", "failed"];
    let root = "";
    let spec: { execution: { env: Record<string, string>; units: { command: { argv: string[] } }[] } } | undefined;
    let input = "";
    const runner: MolqRunner = async (_config, args) => {
      if (args[1] === "submit") {
        root = args[4]!;
        spec = JSON.parse(readFileSync(args[6]!.slice(1), "utf8")) as typeof spec;
        input = readFileSync(spec!.execution.units[0]!.command.argv[3]!, "utf8");
        mkdirSync(join(root, ".molq/jobs/r1"), { recursive: true });
        return { ok: true, result: { ref: { run_id: "r1" } } };
      }
      const state = states.shift()!;
      writeFileSync(join(root, ".molq/jobs/r1/stdout"), state === "queued" ? "" : state === "running" ? "one\n" : "one\ntwo\n");
      return { ok: true, result: { snapshots: [{ state, terminal: state === "failed", exit_code: state === "failed" ? 3 : null, submitted_at: "2026-01-01T00:00:00Z", started_at: "2026-01-01T00:00:05Z", ended_at: "2026-01-01T00:01:05Z" }] } };
    };
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const out: string[] = [], err: string[] = [];
    const deps = { config, molq: new Molq(config, runner), out: (d: Buffer) => out.push(d.toString()), err: (d: Buffer | string) => err.push(d.toString()), signal: new AbortController().signal, sleep: async () => {} };
    const result = await runForeground({ cluster: "testbox", argv: ["make", "-j8"], cwd: "/w", cpus: 8, input: Buffer.from("print(1)"), env: { CARGO_BUILD_JOBS: "8", LAVAS_API_KEY: "s3cret", HOME: "/root", PATH: "/bin" } }, deps);
    expect(result).toEqual({ exit: 3, queuedS: 5, ranS: 60 });
    expect(out.join("")).toBe("one\ntwo\n");
    expect(err.join("")).toContain("waiting for 8 free CPUs on testbox");
    expect(spec!.execution.env).toEqual({ CARGO_BUILD_JOBS: "8", PATH: "/bin" });
    expect(spec!.execution.units[0]!.command.argv.slice(4)).toEqual(["make", "-j8"]);
    expect(input).toBe("print(1)");
    expect(existsSync(root)).toBe(false);
    await expect(runForeground({ argv: ["make"], cwd: "/w", env: {} }, deps)).rejects.toThrow("runs jobs in containers");
  });

  it("cancels the job when its caller is stopped", async () => {
    const dir = home(testbox);
    const calls: string[] = [];
    const stop = new AbortController();
    const runner: MolqRunner = async (_config, args) => {
      calls.push(args[1]!);
      if (args[1] === "submit") return { ok: true, result: { ref: { run_id: "r1" } } };
      if (args[1] === "cancel") return { ok: true, result: {} };
      const over = calls.includes("cancel");
      stop.abort();
      return { ok: true, result: { snapshots: [{ state: over ? "cancelled" : "running", terminal: over, exit_code: over ? 143 : null }] } };
    };
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const result = await runForeground({ cluster: "testbox", argv: ["sleep", "9"], cwd: "/w", env: {} }, { config, molq: new Molq(config, runner), out: () => {}, err: () => {}, signal: stop.signal, sleep: async () => {} });
    expect(result.exit).toBe(143);
    expect(calls).toEqual(["submit", "status", "cancel", "status"]);
  });
});
