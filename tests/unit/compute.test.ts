/**
 * @tack/compute without a runtime: the ledger and watcher against a stand-in
 * molq, each job carried in its session as a DSH job, the HTTP API, and
 * `tack compute` (register into molq's registry; submit bound to a session).
 */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { buildSpec, ComputeService, KEPT, loadConfig, MemoryTable, Molq, MolqServe, parseReply, servicePath, stateOf, type ComputeJob } from "../../packages/compute/src/index.ts";
import { run as computeCommand } from "../../packages/compute/src/command.ts";
import type { MolqRunner } from "../../packages/compute/src/molq.ts";
import { errorText } from "../../packages/compute/src/service.ts";
import { computeTools } from "../../packages/compute/src/tools.ts";
import { computeRequest } from "../../packages/compute/src/web.ts";

function home(config: Record<string, unknown> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "tack-compute-"));
  writeFileSync(join(dir, "compute.json"), JSON.stringify({ cluster: "lavas", defaultImage: "img@sha256:1", ...config }));
  return dir;
}

/** An argument as molq reads it: `@file` is that file's content, there only while the call runs. */
const given = (arg: string) => (arg.startsWith("@") ? readFileSync(arg.slice(1), "utf8") : arg);
const tick = (ms = 20) => new Promise((next) => setTimeout(next, ms));

/** A stand-in molq: records calls, answers submit/status/cancel. */
function fakeMolq(states: string[] = ["running", "succeeded"]) {
  const calls: string[][] = [];
  let polls = 0;
  const runner: MolqRunner = async (_config, args) => {
    calls.push(args.map(given));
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
  const svc = new ComputeService({ config, molq: new Molq(config, molq.runner), table, jobs: () => jobs, ensureSession: async () => live, workspace: async () => dir, logger: { warn: (m) => warnings.push(m) } });
  return { svc, table, molq, jobs, warnings };
}

describe("compute ledger and watcher", () => {
  it("submits through molq to the one cluster, records the job in its session and carries it as a DSH job until molq says it ended", async () => {
    const dir = home();
    const t = service(dir);
    const job = await t.svc.submit({ label: "smoke", sessionId: "session-a", plugin: "agent", argv: ["nvidia-smi"], gpus: 1 });
    expect(job).toMatchObject({ state: "queued", cluster: "lavas", sessionId: "session-a", ref: { run_id: "r1" }, dshJobId: "compute-1" });
    expect(t.molq.calls[0]!.slice(0, 5)).toEqual(["job", "submit", "lavas", "--project-root", join(dir, ".tack")]);
    const spec = JSON.parse(t.molq.calls[0]![6]!) as { execution: { container: { image: string } }; resources: { accelerators: unknown[] } };
    expect(spec.execution.container.image).toBe("img@sha256:1");
    expect(spec.resources.accelerators).toEqual([{ kind: "gpu", quantity: 1, scope: "per_node" }]);
    expect(t.jobs.started[0]).toMatchObject({ owner: "session-a", label: "smoke (lavas)" });
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("running");
    await t.svc.poll();
    expect(t.svc.get(job.id)!.state).toBe("completed");
    const outcome = await t.jobs.started[0]!.hooks.done;
    expect(outcome.status).toBe("completed");
    expect(outcome.result).toContain(`results: ${join(dir, ".tack", ".molq", "jobs", "r1")}`);
    expect(t.jobs.started[0]!.progress).toEqual(["queued", "running", "completed"]);
    // molq serves no logs here: the staged stdout is read instead.
    mkdirSync(join(dir, ".tack", ".molq", "jobs", "r1"), { recursive: true });
    writeFileSync(join(dir, ".tack", ".molq", "jobs", "r1", "stdout"), "GPU 0: A100\n");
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
    await tick();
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

  it("hands a submission that a restart cut short to molq again, with its key, and still releases the waiting ones", async () => {
    const dir = home({ maxLive: { lavas: 1 }, pollMs: 3_600_000 });
    // The first process ended while molq was asked: "a" has no ref, "b" waits here for a place.
    const hanging: MolqRunner = () => new Promise(() => {});
    const first = service(dir, { runner: hanging, calls: [] });
    void first.svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "key-a" });
    await tick(0);
    await first.svc.submit({ label: "b", sessionId: "s", plugin: "cli", argv: ["true"], requestKey: "key-b" });
    expect(first.svc.list().map((job) => [job.label, job.state, job.ref]).sort()).toEqual([["a", "submitting", undefined], ["b", "queued", undefined]]);
    const molq = fakeMolq(["succeeded"]);
    const jobs = fakeJobs();
    const config = () => loadConfig({}, { TACK_HOME: dir });
    const again = new ComputeService({ config, molq: new Molq(config, molq.runner), table: first.table, jobs: () => jobs, logger: { warn: () => {} } });
    const keys = () => molq.calls.filter((call) => call[1] === "submit").map((call) => call.at(-1));
    await again.start();
    await tick();
    expect(keys()).toEqual(["key-a"]);
    await again.poll();
    await tick();
    expect(keys()).toEqual(["key-a", "key-b"]);
    await again.poll();
    again.stop();
    expect(again.list().map((job) => job.state)).toEqual(["completed", "completed"]);
    expect(jobs.started).toHaveLength(2);
  });

  it("leaves a submission alone when its own process is stopping, so the next start hands it over", async () => {
    let answer!: (reply: { ok: boolean; error: { message: string } }) => void;
    const t = service(home(), { runner: () => new Promise((settle) => (answer = settle)), calls: [] });
    const submitted = t.svc.submit({ label: "a", sessionId: "s", plugin: "cli", argv: ["true"] });
    await tick(0);
    t.svc.stop();
    answer({ ok: false, error: { message: "killed" } });
    expect((await submitted).state).toBe("submitting");
  });

  it("marks a job failed when handing it over throws, and gives its place on", async () => {
    let calls = 0;
    const runner: MolqRunner = async () => {
      if (++calls === 1) throw new Error("ENOSPC: no space left");
      return { ok: true, result: { ref: { run_id: `r${calls}` }, snapshot: { state: "queued" } } };
    };
    const t = service(home({ maxLive: { lavas: 1 } }), { runner, calls: [] });
    const [a] = await Promise.all(["a", "b"].map((label) => t.svc.submit({ label, sessionId: "s", plugin: "cli", argv: ["true"] })));
    expect(a).toMatchObject({ state: "failed", error: "ENOSPC: no space left" });
    expect(a!.endedAt).toBeDefined();
    await tick();
    expect(t.svc.list().find((job) => job.label === "b")?.ref).toEqual({ run_id: "r2" });
  });

  it("keeps a job cancelled that was cancelled on its way to molq, while its session opened, or while molq was asked", async () => {
    const holds: Record<string, (() => void) | undefined> = {};
    const hold = (name: string) => new Promise<void>((settle) => (holds[name] = settle));
    const calls: string[] = [];
    let slow = "submit";
    const runner: MolqRunner = async (_config, args) => {
      calls.push(args[1]!);
      if (args[1] === slow) await hold(slow);
      if (args[1] === "submit") return { ok: true, result: { ref: { run_id: "r1" }, snapshot: { state: "queued" } } };
      return { ok: true, result: args[1] === "status" ? { snapshots: [{ state: "running" }] } : {} };
    };
    const t = service(home(), { runner, calls: [] });
    const submit = () => t.svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    const onItsWay = submit();
    await tick(0);
    await t.svc.cancel(t.svc.list()[0]!.id);
    holds.submit!();
    expect((await onItsWay).state).toBe("cancelled");
    expect(calls).toEqual(["submit", "cancel"]);

    slow = "status";
    const asked = await submit();
    const polled = t.svc.poll();
    await tick(0);
    await t.svc.cancel(asked.id);
    holds.status!();
    await polled;
    expect(t.svc.get(asked.id)!.state).toBe("cancelled");

    slow = "";
    const jobs = fakeJobs();
    const config = () => loadConfig({}, { TACK_HOME: home() });
    const opening = new ComputeService({ config, molq: new Molq(config, runner), table: new MemoryTable<ComputeJob>(), jobs: () => jobs, ensureSession: async () => (await hold("session"), true), workspace: async () => home(), logger: { warn: () => {} } });
    const submitted = opening.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    await tick(0);
    await opening.cancel(opening.list()[0]!.id);
    holds.session!();
    await submitted;
    expect(opening.list()[0]!.state).toBe("cancelled");
    expect(jobs.started).toHaveLength(0);
  });

  it("polls clusters side by side: one that hangs holds up neither the others nor their next pass", async () => {
    const dir = home({ clusters: { stuck: { definition: "/d/s.json", scheduler: "external" } } });
    const states = ["running", "succeeded"];
    const asked: string[] = [];
    const runner: MolqRunner = async (_config, args) => {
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
    const dir = home({ imagePreparer: "p" });
    const during: string[] = [];
    const paths: string[] = [];
    const runner: MolqRunner = async (_config, args) => {
      paths.push(...args.filter((arg) => arg.startsWith("@")).map((arg) => arg.slice(1)));
      during.push(...args.filter((arg) => arg.startsWith("@")).map((arg) => `${args.slice(0, 2).join(" ")} ${given(arg)}`));
      if (args[1] === "register") throw new Error("killed");
      return { ok: true, result: {} };
    };
    const molq = new Molq(() => loadConfig({}, { TACK_HOME: dir }), runner, runner);
    const seen: string[][] = [];
    const refs = new Molq(() => loadConfig({}, { TACK_HOME: dir }), async (_config, args, timeoutMs) => (seen.push([...args, String(timeoutMs)]), { ok: true, result: {} }));
    await refs.status({ run_id: "r1" });
    await refs.cancel({ run_id: "r1" });
    await refs.logs({ run_id: "r1" }, "stderr");
    expect(seen.map((args) => args[3])).toEqual(Array(3).fill('{"run_id":"r1"}'));
    expect(seen[0]!.at(-1)).toBe("60000");
    await molq.submit("lavas", dir, { a: 1 }, "k");
    await molq.clusterUpdate("lavas", { b: 1 }, 1);
    await molq.image("plan", { profile: { c: 1 }, lock: { d: 1 } });
    await expect(molq.clusterRegister({ e: 1 })).rejects.toThrow("killed");
    expect(during).toEqual(['job submit {"a":1}', 'cluster update {"b":1}', 'plan --preparer {"c":1}', 'plan --preparer {"d":1}', 'cluster register {"e":1}']);
    expect(paths).toHaveLength(5);
    for (const path of paths) expect([path.startsWith(join(tmpdir(), "tack-molq-")), existsSync(join(path, ".."))]).toEqual([true, false]);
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

describe("a job's run directory", () => {
  it("is in the .tack of the session's project, which git ignores", async () => {
    const repo = home();
    execFileSync("git", ["init", "-q", repo]);
    mkdirSync(join(repo, "src"));
    const config = () => loadConfig({}, { TACK_HOME: repo });
    const deps = { config, molq: new Molq(config, fakeMolq().runner), table: new MemoryTable<ComputeJob>(), logger: { warn: () => {} } };
    const job = await new ComputeService({ ...deps, workspace: async () => join(repo, "src") }).submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"] });
    expect(job.projectRoot).toBe(join(repo, ".tack"));
    expect(execFileSync("git", ["-C", repo, "status", "--porcelain"], { encoding: "utf8" })).toBe("?? compute.json\n");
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

  it("submits nothing: molq does", async () => {
    const err: string[] = [];
    for (const command of ["submit", "run", "wait"]) expect(await computeCommand([command], { home: home(), out: () => {}, err: (text) => err.push(text) })).toBe(1);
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
      expect(said).toContain("jobs may name testbox");
    } finally {
      delete process.env.TACK_HOME;
    }
    expect(loadConfig({}, { TACK_HOME: dir })).toMatchObject({ cluster: "lavas", clusters: { testbox: { definition, scheduler: "shell" } } });
    const t = service(dir);
    await t.svc.submit({ label: "build", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "testbox", cwd: "/w", cpus: 8 });
    expect(t.molq.calls[0]![2]).toBe("testbox");
    const spec = JSON.parse(t.molq.calls[0]![6]!) as { execution: Record<string, unknown> };
    expect(spec.execution).toMatchObject({ cwd: "/w", env: {} });
    expect(spec.execution).not.toHaveProperty("container");
    await expect(t.svc.submit({ label: "x", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "nowhere" })).rejects.toThrow("no cluster nowhere");
    await expect(t.svc.submit({ label: "x", sessionId: "s", plugin: "agent", argv: ["make"], cluster: "testbox", image: "i@sha256:1" })).rejects.toThrow("no image");
  });
});

describe("the molq service", () => {
  /** A molq whose `serve` lives until it is killed and answers `ping` while it does. */
  function fakeServed(dir: string) {
    const molq = join(dir, "molq");
    writeFileSync(molq, `#!/bin/bash
[ "$1" = serve ] && { echo "$LAVAS_API_KEY" >> ${dir}/starts; echo $$ > ${dir}/pid; exec sleep 60; }
[ "$3" = ping ] && kill -0 "$(cat ${dir}/pid 2>/dev/null)" 2>/dev/null
`, { mode: 0o755 });
    return molq;
  }
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 200 && !done(); i += 1) await tick(25);
    expect(done()).toBe(true);
  };

  it("is started once with the scheduler's key, again when it dies, and names itself in a private file without that key", async () => {
    const dir = home({ env: { LAVAS_API_KEY: "k3y" } });
    const config = () => ({ ...loadConfig({}, { TACK_HOME: dir }), molq: fakeServed(dir) });
    const starts = () => (existsSync(join(dir, "starts")) ? readFileSync(join(dir, "starts"), "utf8") : "");
    const serve = new MolqServe({ config, logger: { warn: () => {} }, everyMs: 30 });
    const second = new MolqServe({ config, logger: { warn: () => {} }, everyMs: 30 });
    try {
      await serve.start();
      await second.start();
      expect(starts()).toBe("k3y\n");
      const path = servicePath(config());
      const { serve: listens, client } = JSON.parse(readFileSync(path, "utf8")) as { serve: { port: number; token: string }; client: { endpoint: string; token: string } };
      expect(client).toEqual({ endpoint: `http://127.0.0.1:${listens.port}`, token: listens.token });
      expect(statSync(path).mode & 0o777).toBe(0o600);
      expect(readFileSync(path, "utf8")).not.toContain("k3y");
      second.stop();
      process.kill(Number(readFileSync(join(dir, "pid"), "utf8")));
      await until(() => starts() === "k3y\nk3y\n");
    } finally {
      serve.stop();
      second.stop();
    }
  });

  it("is not started before a cluster is registered", async () => {
    const dir = home({ cluster: undefined });
    const serve = new MolqServe({ config: () => ({ ...loadConfig({}, { TACK_HOME: dir }), molq: fakeServed(dir) }), logger: { warn: () => {} } });
    await serve.start();
    serve.stop();
    expect(existsSync(join(dir, "starts"))).toBe(false);
  });

  it("is what compute_guide tells an agent to submit through", async () => {
    const dir = home({ clusters: { testbox: { definition: "/d", scheduler: "shell" } } });
    const t = service(dir);
    const tools = computeTools(t.svc, () => loadConfig({}, { TACK_HOME: dir })) as { name: string; execute(args: unknown, exec: unknown): Promise<{ text: string }> }[];
    expect(tools.map((tool) => tool.name)).toEqual(["compute_guide", "compute_status", "compute_cancel", "compute_logs"]);
    const { text } = await tools[0]!.execute({}, { agent: { session: { id: "s" } } });
    expect(text).toContain(`molq --config ${join(dir, "molq.json")} job submit <cluster> --project-root ${join(dir, ".tack")}`);
    expect(text).toContain("lavas (default)");
    expect(text).toContain("testbox: a plain machine");
  });
});
