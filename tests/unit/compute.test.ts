/**
 * @tack/compute without a runtime: the ledger and watcher against a stand-in
 * molq, each job carried in its session as a DSH job, the HTTP API, and
 * `tack compute`. Clusters, limits and preferences are molq's: Tack asks.
 */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpec, ComputeService, KEPT, loadConfig, MemoryTable, Molq, MolqServe, molqClient, parseReply, stateOf, type ComputeJob } from "../../packages/compute/src/index.ts";
import { run as computeCommand } from "../../packages/compute/src/command.ts";
import type { MolqRunner } from "../../packages/compute/src/molq.ts";
import { errorText } from "../../packages/compute/src/service.ts";
import { computeTools } from "../../packages/compute/src/tools.ts";
import { computeRequest } from "../../packages/compute/src/web.ts";

function home(config: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tack-compute-"));
  if (Object.keys(config).length > 0) writeFileSync(join(dir, "compute.json"), JSON.stringify(config));
  return dir;
}

/** An argument as molq reads it: `@file` is that file's content, there only while the call runs. */
const given = (arg: string) => (arg.startsWith("@") ? readFileSync(arg.slice(1), "utf8") : arg);
const tick = (ms = 20) => new Promise((next) => setTimeout(next, ms));

/** molq's settings, asked for before a job that names no cluster. */
const settings = (args: readonly string[], values: Record<string, unknown> = { default_cluster: "main" }) =>
  args[0] === "rpc" ? { ok: true, result: { value: values[(JSON.parse(args[3]!) as { key: string }).key] ?? null } } : undefined;

/** A stand-in molq: records calls, answers submit/status/cancel. */
function fakeMolq(states: string[] = ["running", "succeeded"], values?: Record<string, unknown>) {
  const calls: string[][] = [];
  let polls = 0;
  const runner: MolqRunner = async (_config, args) => {
    const setting = settings(args, values);
    if (setting !== undefined) return setting;
    calls.push(args.map(given));
    if (args[0] === "job" && args[1] === "submit") return { ok: true, result: { outcome: "accepted", ref: { run_id: "r1", native_id: "sb-1" }, snapshot: { state: "queued", raw_state: "SANDBOX_STATE_PENDING" } } };
    if (args[0] === "job" && args[1] === "status") {
      const state = states[Math.min(polls++, states.length - 1)]!;
      return { ok: true, result: { snapshots: [{ state, raw_state: state.toUpperCase(), terminal: state === "succeeded" || state === "failed", exit_code: state === "succeeded" ? 0 : null }] } };
    }
    if (args[0] === "job" && args[1] === "cancel") return { ok: true, result: {} };
    if (args[0] === "job" && args[1] === "logs") return { ok: true, result: { text: "GPU 0: A100\n" } };
    if (args[0] === "cluster") return { ok: true, result: [{ name: "main", scheduler: "external", revision: 4, external: { config: { user_group: "g" } } }, { name: "box", scheduler: "shell", capacity: { cpus: 8 } }] as never };
    if (args[0] === "preset") return { ok: true, result: [{ key: "one-gpu", value: { note: "for tests" } }] as never };
    if (args[0] === "project") return { ok: true, result: [{ path: "/p", defaults: { scheduling: { account: "chem" } } }] as never };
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
  const svc = new ComputeService({ config, molq: new Molq(config, molq.runner), table, jobs: () => jobs, ensureSession: async () => live, workspace: async () => dir, logger: { warn: (m) => warnings.push(m) } });
  return { svc, table, molq, jobs, warnings };
}

describe("compute ledger and watcher", () => {
  it("submits through molq to its default cluster, records the job in its session and carries it as a DSH job until molq says it ended", async () => {
    const dir = home();
    const t = service(dir);
    const job = await t.svc.submit({ label: "smoke", sessionId: "session-a", plugin: "agent", argv: ["nvidia-smi"], cwd: "/w", gpus: 1 });
    expect(job).toMatchObject({ state: "queued", cluster: "main", sessionId: "session-a", ref: { run_id: "r1" }, dshJobId: "compute-1" });
    expect(t.molq.calls[0]!.slice(0, 5)).toEqual(["job", "submit", "main", "--project-root", join(dir, ".tack")]);
    const spec = JSON.parse(t.molq.calls[0]![6]!) as { execution: { cwd: string }; resources: { accelerators: unknown[] } };
    expect(spec.execution.cwd).toBe("/w");
    expect(spec.resources.accelerators).toEqual([{ kind: "gpu", quantity: 1, scope: "per_node" }]);
    expect(t.jobs.started[0]).toMatchObject({ owner: "session-a", label: "smoke (main)" });
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("running");
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("completed");
    const outcome = await t.jobs.started[0]!.hooks.done;
    expect(outcome.status).toBe("completed");
    expect(outcome.result).toContain(`results: ${join(dir, ".tack", ".molq", "jobs", "r1")}`);
    expect(t.jobs.started[0]!.progress).toEqual(["queued", "running", "completed"]);
    expect(await t.svc.logs(job.id)).toBe("GPU 0: A100\n");
  });

  it("says why a queued job does not start, once molq knows", async () => {
    const said: { native_diagnostic?: unknown } = {};
    const runner: MolqRunner = async (_config, args) =>
      settings(args) ?? { ok: true, result: args[1] === "submit" ? { ref: { run_id: "r1" }, snapshot: { state: "queued", raw_state: "MOLQ_WAITING" } } : { snapshots: [{ state: "queued", raw_state: "MOLQ_WAITING", ...said }] } };
    const t = service(home(), { runner, calls: [] });
    const job = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    said.native_diagnostic = { error: { message: "no such image" } };
    await t.svc.poll();
    expect(t.svc.get(job.id)).toMatchObject({ state: "queued", diagnostic: said.native_diagnostic });
  });

  it("returns the same job for the same request key, and records a refused submit as failed", async () => {
    const t = service(home());
    const a = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "k1" });
    const b = await t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "k1" });
    expect(b.id).toBe(a.id);
    expect(t.molq.calls.filter((c) => c[1] === "submit")).toHaveLength(1);
    const refusing: MolqRunner = async (_config, args) => settings(args) ?? { ok: false, error: { message: "image not pinned" } };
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
    const bare = service(home(), fakeMolq([], {}));
    await expect(bare.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] })).rejects.toThrow(/default_cluster/);
  });

  it("holds nothing back: a job that waits for its turn waits in molq, under the ref it keeps", async () => {
    const calls: string[] = [];
    const runner: MolqRunner = async (_config, args) => {
      const setting = settings(args);
      if (setting !== undefined) return setting;
      calls.push(args[1]!);
      return { ok: true, result: { ref: { run_id: `r${calls.length}`, native_id: `molq-${calls.length}` }, snapshot: { state: "queued", raw_state: "MOLQ_WAITING" } } };
    };
    const t = service(home(), { runner, calls: [] });
    const jobs = await Promise.all(["a", "b", "c"].map((label) => t.svc.submit({ label, sessionId: "s", plugin: "agent", argv: ["true"] })));
    expect(calls).toEqual(["submit", "submit", "submit"]);
    expect(jobs.map((job) => [job.state, job.rawState, job.ref !== undefined])).toEqual(Array(3).fill(["queued", "MOLQ_WAITING", true]));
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

  it("hands a submission that a restart cut short to molq again, with its key", async () => {
    const dir = home({ pollMs: 3_600_000 });
    // The first process ended while molq was asked: the job has no ref.
    const hanging: MolqRunner = async (_config, args) => settings(args) ?? new Promise(() => {});
    const first = service(dir, { runner: hanging, calls: [] });
    void first.svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "key-a" });
    await tick();
    expect(first.svc.list().map((job) => [job.state, job.ref])).toEqual([["submitting", undefined]]);
    const molq = fakeMolq(["succeeded"]);
    const jobs = fakeJobs();
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const again = new ComputeService({ config, molq: new Molq(config, molq.runner), table: first.table, jobs: () => jobs, logger: { warn: () => {} } });
    await again.start();
    await tick();
    expect(molq.calls.filter((call) => call[1] === "submit").map((call) => call.at(-1))).toEqual(["key-a"]);
    await again.poll();
    again.stop();
    expect(again.list().map((job) => job.state)).toEqual(["completed"]);
    expect(jobs.started).toHaveLength(1);
  });

  it("leaves a submission alone when its own process is stopping, so the next start hands it over", async () => {
    let answer!: (reply: { ok: boolean; error: { message: string } }) => void;
    const t = service(home(), { runner: async (_config, args) => settings(args) ?? new Promise((settle) => (answer = settle)), calls: [] });
    const submitted = t.svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["true"] });
    await tick();
    t.svc.stop();
    answer({ ok: false, error: { message: "killed" } });
    expect((await submitted).state).toBe("submitting");
  });

  it("marks a job failed when handing it over throws", async () => {
    const runner: MolqRunner = async (_config, args) => {
      const setting = settings(args);
      if (setting === undefined) throw new Error("ENOSPC: no space left");
      return setting;
    };
    const job = await service(home(), { runner, calls: [] }).svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["true"] });
    expect(job).toMatchObject({ state: "failed", error: "ENOSPC: no space left" });
    expect(job.endedAt).toBeDefined();
  });

  it("keeps a job cancelled that was cancelled on its way to molq, while its session opened, or while molq was asked", async () => {
    const holds: Record<string, (() => void) | undefined> = {};
    const hold = (name: string) => new Promise<void>((settle) => (holds[name] = settle));
    const calls: string[] = [];
    let slow = "submit";
    const runner: MolqRunner = async (_config, args) => {
      const setting = settings(args);
      if (setting !== undefined) return setting;
      calls.push(args[1]!);
      if (args[1] === slow) await hold(slow);
      if (args[1] === "submit") return { ok: true, result: { ref: { run_id: "r1" }, snapshot: { state: "queued" } } };
      return { ok: true, result: args[1] === "status" ? { snapshots: [{ state: "running" }] } : {} };
    };
    const t = service(home(), { runner, calls: [] });
    const submit = () => t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    const onItsWay = submit();
    await tick();
    await t.svc.cancel(t.svc.list()[0]!.id);
    holds.submit!();
    expect((await onItsWay).state).toBe("cancelled");
    expect(calls).toEqual(["submit", "cancel"]);

    slow = "status";
    const asked = await submit();
    const polled = t.svc.poll();
    await tick();
    await t.svc.cancel(asked.id);
    holds.status!();
    await polled;
    expect(t.svc.get(asked.id)!.state).toBe("cancelled");

    slow = "";
    const jobs = fakeJobs();
    const config = () => loadConfig({}, { TACK_HOME: home() });
    const opening = new ComputeService({ config, molq: new Molq(config, runner), table: new MemoryTable<ComputeJob>(), jobs: () => jobs, ensureSession: async () => (await hold("session"), true), workspace: async () => home(), logger: { warn: () => {} } });
    const submitted = opening.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    await tick();
    await opening.cancel(opening.list()[0]!.id);
    holds.session!();
    await submitted;
    expect(opening.list()[0]!.state).toBe("cancelled");
    expect(jobs.started).toHaveLength(0);
  });

  it("polls clusters side by side: one that hangs holds up neither the others nor their next pass", async () => {
    const dir = home();
    const states = ["running", "succeeded"];
    const asked: string[] = [];
    const runner: MolqRunner = async (_config, args) => {
      const setting = settings(args);
      if (setting !== undefined) return setting;
      if (args[1] === "submit") return { ok: true, result: { ref: { run_id: args[2] }, snapshot: { state: "queued" } } };
      asked.push(given(args[3]!));
      return args[3]!.includes("stuck") ? new Promise(() => {}) : { ok: true, result: { snapshots: [{ state: states.shift() }] } };
    };
    const t = service(dir, { runner, calls: [] });
    const good = await t.svc.submit({ label: "good", sessionId: "s", plugin: "cli", argv: ["true"] });
    await t.svc.submit({ label: "bad", sessionId: "s", plugin: "cli", argv: ["true"], cluster: "stuck" });
    void t.svc.poll();
    await tick();
    expect(t.svc.get(good.id)!.state).toBe("running");
    void t.svc.poll();
    await tick();
    expect(t.svc.get(good.id)!.state).toBe("completed");
    expect(asked.filter((ref) => ref.includes("stuck"))).toHaveLength(1);
  });

  it("gives molq a job's ref on the command line and leaves no argument file behind", async () => {
    const dir = home();
    const during: string[] = [];
    const paths: string[] = [];
    const runner: MolqRunner = async (_config, args) => {
      paths.push(...args.filter((arg) => arg.startsWith("@")).map((arg) => arg.slice(1)));
      during.push(...args.filter((arg) => arg.startsWith("@")).map((arg) => `${args.slice(0, 2).join(" ")} ${given(arg)}`));
      if (args[1] === "build") throw new Error("killed");
      return settings(args) ?? { ok: true, result: {} };
    };
    const molq = new Molq(() => loadConfig({}, { TACK_HOME: dir }), runner);
    const seen: string[][] = [];
    const refs = new Molq(() => loadConfig({}, { TACK_HOME: dir }), async (_config, args, timeoutMs) => (seen.push([...args, String(timeoutMs)]), { ok: true, result: {} }));
    await refs.status({ run_id: "r1" });
    await refs.cancel({ run_id: "r1" });
    await refs.logs({ run_id: "r1" }, "stderr");
    expect(seen.map((args) => args[3])).toEqual(Array(3).fill('{"run_id":"r1"}'));
    expect(seen[0]!.at(-1)).toBe("60000");
    await molq.submit("main", dir, { a: 1 }, "k");
    await molq.image("main", "plan", { profile: { c: 1 }, lock: { d: 1 } });
    await expect(molq.image("main", "build", { profile: { e: 1 } })).rejects.toThrow("killed");
    expect(during).toEqual(['job submit {"a":1}', 'image plan {"c":1}', 'image plan {"d":1}', 'image build {"e":1}']);
    expect(paths).toHaveLength(4);
    for (const path of paths) expect([path.startsWith(join(tmpdir(), "tack-molq-")), existsSync(join(path, ".."))]).toEqual([true, false]);
  });

  it("maps molq's states and parses its replies", () => {
    expect(["succeeded", "failed", "cancelled", "running", "queued", "lost"].map((state) => stateOf({ state }))).toEqual(["completed", "failed", "cancelled", "running", "queued", "lost"]);
    expect(stateOf({ state: "weird", terminal: true })).toBe("failed");
    expect(parseReply('noise\n{"id":1,"result":{"a":1}}')).toEqual({ ok: true, result: { a: 1 } });
    expect(parseReply('{"error":{"message":"m","data":{"kind":"K","message":"detail"}}}')).toEqual({ ok: false, error: { kind: "K", message: "detail" } });
    expect(() => buildSpec({})).toThrow(/argv/);
  });
});

describe("a job's run directory", () => {
  it("is in the .tack of the session's project, which git ignores", async () => {
    const repo = home();
    execFileSync("git", ["init", "-q", repo]);
    mkdirSync(join(repo, "src"));
    const config = () => loadConfig({}, { TACK_HOME: repo });
    const deps = { config, molq: new Molq(config, fakeMolq().runner), table: new MemoryTable<ComputeJob>(), logger: { warn: () => {} } };
    const job = await new ComputeService({ ...deps, workspace: async () => join(repo, "src") }).submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    expect(job.projectRoot).toBe(join(repo, ".tack"));
    expect(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" })).toBe("");
    await expect(new ComputeService(deps).submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] })).rejects.toThrow("project root");
  });
});

describe("the ledger's size", () => {
  it("keeps the last finished jobs and every unfinished one", async () => {
    const table = new MemoryTable<ComputeJob>();
    const at = (n: number) => new Date(Date.UTC(2026, 0, 1) + n * 1000).toISOString();
    const add = (id: string, state: ComputeJob["state"], n: number) =>
      table.put(id, { id, label: id, sessionId: "s", plugin: "cli", cluster: "lavas", projectRoot: "/r", requestKey: id, spec: {}, state, submittedAt: at(n), updatedAt: at(n) });
    await add("going", "running", 0);
    for (let n = 1; n <= KEPT; n += 1) await add(`c-${n}`, "completed", n);
    const service = new ComputeService({ config: () => loadConfig({}, { TACK_HOME: home() }), molq: {} as never, table, logger: { info: () => {}, warn: () => {} } });
    await add("last", "queued", KEPT + 1);
    await service.cancel("last");
    expect(table.get("c-1")).toBeUndefined();
    for (const id of ["c-2", "last", "going"]) expect(table.get(id)?.id).toBe(id);
    expect([...table.entries()]).toHaveLength(KEPT + 1);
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
    const call = (body: unknown) => computeRequest(t.svc, new Request("http://h/api/tack/compute", { method: "POST", body: JSON.stringify(body) }));
    expect((await call({ action: "delete" })).status).toBe(400);
    await t.svc.cancel(b.id);
    expect(await (await call({ action: "delete", jobs: [b.id] })).json()).toEqual({ deleted: [b.id], refused: [] });
  });
});

describe("compute API", () => {
  it("lists by session, and takes no job: those are submitted with molq", async () => {
    const t = service(home());
    await t.svc.submit({ label: "a", sessionId: "session-1", plugin: "x", argv: ["true"] });
    await t.svc.submit({ label: "b", sessionId: "session-2", plugin: "x", argv: ["true"] });
    const listed = (await (await computeRequest(t.svc, new Request("http://h/api/tack/compute?session=session-1"))).json()) as { jobs: ComputeJob[] };
    expect(listed.jobs.map((job) => job.label)).toEqual(["a"]);
    const post = await computeRequest(t.svc, new Request("http://h/api/tack/compute", { method: "POST", body: JSON.stringify({ action: "submit", label: "c", session: "session-1", argv: ["true"] }) }));
    expect(post.status).toBe(400);
  });

  it("lists jobs with what they asked for but not their whole spec, which ?job= has", async () => {
    const t = service(home());
    const { id } = await t.svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["bash", "-c", "a long script"], gpus: 1 });
    const get = async (query: string) => await (await computeRequest(t.svc, new Request(`http://h/api/tack/compute?${query}`))).json() as { job: ComputeJob; jobs: ComputeJob[] };
    const [row] = (await get("session=s")).jobs;
    expect(Object.keys(row!.spec)).toEqual(["resources"]);
    expect(row!.spec.resources).toMatchObject({ accelerators: [{ kind: "gpu", quantity: 1 }] });
    expect(JSON.stringify((await get(`job=${id}`)).job.spec)).toContain("a long script");
    expect(JSON.stringify(t.svc.get(id)!.spec)).toContain("a long script");
  });
});

describe("tack compute", () => {
  it("keeps no cluster: a compute.json that still names one is refused with the place it belongs to", () => {
    expect(() => loadConfig({}, { TACK_HOME: home({ cluster: "main", maxLive: { main: 1 } }) })).toThrow(/set in molq, not here/);
    expect(loadConfig({}, { TACK_HOME: home() })).toEqual({ molq: "molq", pollMs: 30_000 });
  });

  it("submits nothing: molq does", async () => {
    const err: string[] = [];
    for (const command of ["submit", "run", "wait", "register"]) expect(await computeCommand([command], { home: home(), out: () => {}, err: (text) => err.push(text) })).toBe(1);
    expect(err.join("")).toContain("unknown command: submit");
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

it("takes a job for a named cluster", async () => {
  const t = service(home());
  await t.svc.submit({ label: "build", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "box", cwd: "/w", cpus: 8 });
  expect(t.molq.calls[0]![2]).toBe("box");
  const spec = JSON.parse(t.molq.calls[0]![6]!) as { execution: Record<string, unknown> };
  expect(spec.execution).toMatchObject({ cwd: "/w", env: {} });
});

describe("the molq service", () => {
  /** A molq whose `serve` lives until it is killed and answers `ping` while it does. */
  function fakeServed(dir: string) {
    const molq = join(dir, "molq");
    writeFileSync(molq, `#!/bin/bash
[ "$1" = serve ] && { echo "$*" >> ${dir}/starts; echo $$ > ${dir}/pid; exec sleep 60; }
[ "$1" = ping ] && kill -0 "$(cat ${dir}/pid 2>/dev/null)" 2>/dev/null
`, { mode: 0o755 });
    return molq;
  }
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) await tick(25);
    expect(done()).toBe(true);
  };

  it("is started once with molq's own configuration, and again when it dies", async () => {
    const dir = home();
    const config = () => ({ ...loadConfig({}, { TACK_HOME: dir }), molq: fakeServed(dir) });
    const starts = () => (existsSync(join(dir, "starts")) ? readFileSync(join(dir, "starts"), "utf8") : "");
    const serve = new MolqServe({ config, logger: { warn: () => {} }, everyMs: 30 });
    const second = new MolqServe({ config, logger: { warn: () => {} }, everyMs: 30 });
    try {
      await serve.start();
      await second.start();
      expect(starts()).toBe("serve\n");
      second.stop();
      process.kill(Number(readFileSync(join(dir, "pid"), "utf8")));
      await until(() => starts() === "serve\nserve\n");
    } finally {
      serve.stop();
      second.stop();
    }
  });

  it("gives an agent what the machine's owner set in molq, and no scheduler secrets of a cluster", async () => {
    const dir = home();
    const t = service(dir, fakeMolq([], { default_cluster: "main", gpu_budget: 1 }));
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const tools = computeTools(t.svc, new Molq(config, t.molq.runner), config) as { name: string; execute(args: unknown, exec: unknown): Promise<{ text: string }> }[];
    expect(tools.map((tool) => tool.name)).toEqual(["compute_guide", "compute_status", "compute_cancel", "compute_logs"]);
    const { text } = await tools[0]!.execute({}, { agent: { session: { id: "s" } } });
    expect(text).toContain(`molq job submit <cluster> --project-root ${join(dir, ".tack")}`);
    expect(JSON.parse(text.split("\n")[1]!)).toEqual({
      default_cluster: "main", gpu_budget: 1, cpu_budget: null,
      clusters: [{ name: "main", scheduler: "external" }, { name: "box", scheduler: "shell", capacity: { cpus: 8 } }],
      presets: [{ key: "one-gpu", value: { note: "for tests" } }],
      projects: [{ path: "/p", defaults: { scheduling: { account: "chem" } } }],
    });
  });

  it("is not needed to start a run: without molq there is no default cluster", async () => {
    const config = loadConfig({}, { TACK_HOME: home() });
    expect(await molqClient(config, fakeMolq().runner)).toEqual({ command: "molq", cluster: "main" });
    expect(await molqClient(config, async () => ({ ok: false, error: { message: "no molq" } }))).toEqual({ command: "molq" });
  });
});
