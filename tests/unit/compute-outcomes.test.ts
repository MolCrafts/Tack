/**
 * What Tack does when molq does not say what became of a job: nothing is
 * called failed that may be running, and nothing is asked about for ever.
 */
import { describe, expect, it } from "@rstest/core";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ABSENT_MS, apply, type ComputeJob, ComputeService, CONFIRM_MS, loadConfig, MemoryTable, Molq, MolqServe, parseReply } from "../../packages/compute/src/index.ts";
import { execMolq, type MolqReply, type MolqRunner } from "../../packages/compute/src/molq.ts";

const home = () => mkdtempSync(join(tmpdir(), "tack-compute-"));
const tick = (ms = 20) => new Promise((next) => setTimeout(next, ms));
const until = async (done: () => boolean) => {
  for (let n = 0; n < 400 && !done(); n += 1) await tick(25);
  expect(done()).toBe(true);
};
const accepted: MolqReply = { ok: true, result: { ref: { run_id: "r1" }, snapshot: { state: "running", raw_state: "R" } } };
const unknown: MolqReply = { ok: false, error: { kind: "OUTCOME_UNKNOWN", message: "RPC connection failed", outcome: "unknown" } };
const seen = (snapshot: Record<string, unknown>): MolqReply => ({ ok: true, result: { snapshots: [snapshot] } });

/** A service whose molq gives these answers in turn (the last one again and again), and a clock the test sets. */
function setup(answers: { submit?: (MolqReply | Error)[]; status?: MolqReply[] }, table = new MemoryTable<ComputeJob>()) {
  const dir = home();
  const calls: string[][] = [];
  const next = <T>(list: T[] = []) => (list.length > 1 ? list.shift()! : list[0]!);
  const runner: MolqRunner = async (_config, args) => {
    if (args[0] === "rpc") return { ok: true, result: { value: "main" } };
    calls.push([...args]);
    if (args[1] === "submit") {
      const answer = next(answers.submit);
      if (answer instanceof Error) throw answer;
      return answer;
    }
    return args[1] === "status" ? next(answers.status) : { ok: true, result: {} };
  };
  const config = () => ({ ...loadConfig({}, { TACK_HOME: dir }), pollMs: 0 });
  const ended: Promise<{ status: string; detail?: string }>[] = [];
  const warnings: string[] = [];
  const clock = { at: Date.now() };
  const jobs = { start: (spec: { run(job: { id: string; append(): void; updateProgress(): void }): { done: Promise<{ status: string; detail?: string }> } }) => `compute-${ended.push(spec.run({ id: "j", append: () => {}, updateProgress: () => {} }).done)}` };
  const svc = new ComputeService({ config, molq: new Molq(config, runner), table, jobs: () => jobs as never, workspace: async () => dir, logger: { warn: (text) => warnings.push(text) }, now: () => new Date(clock.at) });
  const submit = (requestKey = "k") => svc.submit({ label: "x", sessionId: "s", plugin: "cli", argv: ["true"], requestKey });
  const keys = () => calls.filter((call) => call[1] === "submit").map((call) => call.at(-1));
  return { svc, table, calls, keys, submit, ended, warnings, clock };
}

describe("a submission molq did not confirm", () => {
  it("stays on its way and is handed over again under its key until molq has an answer", async () => {
    const t = setup({ submit: [unknown, { ok: false, error: { kind: "RUNTIME_UNAVAILABLE", message: "no serve", outcome: "not_applied" } }, accepted], status: [seen({ state: "succeeded", raw_state: "C", terminal: true, exit_code: 0 })] });
    const job = await t.submit();
    expect(job).toMatchObject({ state: "submitting", unconfirmed: true });
    expect([job.ref, job.endedAt, job.error]).toEqual([undefined, undefined, undefined]);
    // The session has it as a job already, so whoever waits hears how it ends.
    expect(t.ended).toHaveLength(1);
    expect(t.svc.byRef({ run_id: job.id })?.id).toBe(job.id);
    await t.svc.poll();
    // That molq cannot be asked now says nothing about the first time.
    expect(t.svc.get(job.id)!.state).toBe("submitting");
    await t.svc.poll();
    expect(t.svc.get(job.id)).toMatchObject({ state: "running", ref: { run_id: "r1" } });
    expect(t.svc.get(job.id)).not.toHaveProperty("unconfirmed");
    expect(t.svc.get(job.id)!.diagnostic).toBeUndefined();
    expect([t.svc.byRef({ run_id: job.id })?.id, t.svc.byRef({ run_id: "r1" })?.id]).toEqual([job.id, job.id]);
    expect(t.keys()).toEqual(["k", "k", "k"]);
    await t.svc.poll();
    expect((await t.ended[0]!).status).toBe("completed");
  });

  it("fails when molq refuses it after all, and when molq could never be reached", async () => {
    const refused: MolqReply = { ok: false, error: { kind: "SUBMISSION_REJECTED", message: "no such partition", outcome: "not_applied" } };
    const later = setup({ submit: [unknown, refused] });
    const { id } = await later.submit();
    await later.svc.poll();
    expect(later.svc.get(id)).toMatchObject({ state: "failed" });
    expect((await later.ended[0]!).status).toBe("failed");
    expect((await setup({ submit: [refused] }).submit()).state).toBe("failed");
    expect((await setup({ submit: [new Error("ENOSPC")] }).submit()).state).toBe("failed");
  });

  it("is lost, not submitted twice, when it is older than what molq remembers of a key", async () => {
    const t = setup({ submit: [unknown, accepted] });
    const { id } = await t.submit();
    t.clock.at += CONFIRM_MS + 1;
    await t.svc.poll();
    expect(t.svc.get(id)).toMatchObject({ state: "lost" });
    expect(t.keys()).toEqual(["k"]);
  });

  it("is cancelled at molq when it turns up after it was cancelled here", async () => {
    const t = setup({ submit: [unknown, accepted] });
    const { id } = await t.submit();
    expect((await t.svc.cancel(id)).state).toBe("cancelled");
    expect((await t.ended[0]!).status).toBe("killed");
    await t.svc.poll();
    expect(t.calls.at(-1)!.slice(0, 2)).toEqual(["job", "cancel"]);
    expect(t.svc.get(id)).toMatchObject({ state: "cancelled", ref: { run_id: "r1" } });
    await t.svc.poll();
    expect(t.keys()).toHaveLength(2);
  });

  it("is told from one that never ran by what the command left", async () => {
    expect(parseReply("", "molq job submit failed: timed out").error).toMatchObject({ outcome: "unknown" });
    expect(parseReply("{half", "x").error).toMatchObject({ outcome: "unknown" });
    const dir = home();
    const config = { molq: join(dir, "none"), pollMs: 1000 };
    expect((await execMolq(config, ["job", "submit"], 1000)).error).toMatchObject({ outcome: "not_applied" });
    const slow = join(dir, "slow");
    writeFileSync(slow, "#!/bin/bash\nexec sleep 5\n");
    chmodSync(slow, 0o755);
    expect((await execMolq({ molq: slow, pollMs: 1000 }, ["job", "submit"], 50)).error).toMatchObject({ outcome: "unknown" });
  });
});

describe("a job molq does not know", () => {
  it("is lost at once when molq says so, and followed on while molq only cannot tell", async () => {
    const passing: MolqReply = seen({ state: "unknown", error: { kind: "SCHEDULER_UNAVAILABLE", message: "squeue timed out" } });
    const t = setup({ submit: [accepted], status: [passing, passing, { ok: false, error: { kind: "REGISTRY_MISMATCH", message: "JobRef belongs to a different registry" } }] });
    const { id } = await t.submit();
    await t.svc.poll();
    await t.svc.poll();
    expect(t.svc.get(id)!.state).toBe("running");
    expect(t.warnings).toHaveLength(1);
    await t.svc.poll();
    expect(t.svc.get(id)!.state).toBe("lost");
    expect((await t.ended[0]!).status).toBe("failed");
  });

  it("is lost when molq has had no record of it for long, and not after a gap", async () => {
    const absent = seen({ state: "unknown", source: "absent", raw_state: "" });
    const t = setup({ submit: [accepted], status: [absent, seen({ state: "running", raw_state: "R" }), absent] });
    const { id } = await t.submit();
    await t.svc.poll();
    expect(t.svc.get(id)).toMatchObject({ state: "running" });
    t.clock.at += ABSENT_MS + 1;
    await t.svc.poll();
    expect(t.svc.get(id)).not.toHaveProperty("absentSince");
    await t.svc.poll();
    t.clock.at += ABSENT_MS + 1;
    await t.svc.poll();
    expect(t.svc.get(id)!.state).toBe("lost");
  });
});

it("a completion that could not be written is written by a later pass, and only then told", async () => {
  const table = new MemoryTable<ComputeJob>();
  const t = setup({ submit: [accepted], status: [seen({ state: "succeeded", raw_state: "C", exit_code: 0 })] }, table);
  const { id } = await t.submit();
  const kept = t.svc.get(id)!;
  const put = table.put.bind(table);
  const told: string[] = [];
  t.svc.onChange((job) => told.push(job.state));
  table.put = async () => { throw new Error("ENOSPC"); };
  await t.svc.poll();
  expect([t.svc.get(id)!.state, told, t.warnings.length]).toEqual(["running", [], 1]);
  table.put = put;
  await t.svc.poll();
  expect(told).toEqual(["completed"]);
  expect((await t.ended[0]!).status).toBe("completed");
  expect(kept.state).toBe("running");
});

/** A molq whose service answers `ping` only while the file `ok` is there. */
function molqServe(dir: string) {
  const molq = join(dir, "molq");
  writeFileSync(molq, `#!/bin/bash\n[ "$1" = serve ] && { echo x >> ${dir}/starts; exec sleep 60; }\n[ -e ${dir}/ok ]\n`, { mode: 0o755 });
  return { molq, starts: () => (existsSync(join(dir, "starts")) ? readFileSync(join(dir, "starts"), "utf8").trim().split("\n").length : 0) };
}

it("a service that leaves one ping unanswered goes on, and one with a submission under way gets more time", async () => {
  const dir = home();
  const { molq, starts } = molqServe(dir);
  let busy = true;
  const serve = new MolqServe({ config: () => ({ molq, pollMs: 1000 }), logger: { warn: () => {} }, busy: () => busy, everyMs: 20 });
  const look = () => (serve as unknown as { look(): Promise<void> }).look();
  const first = serve.start();
  await until(() => starts() === 1);
  writeFileSync(join(dir, "ok"), "");
  await first;
  clearTimeout((serve as unknown as { timer: NodeJS.Timeout }).timer);
  try {
    rmSync(join(dir, "ok"));
    for (let n = 0; n < 5; n += 1) await look();
    expect(starts()).toBe(1);
    writeFileSync(join(dir, "ok"), "");
    await look();
    rmSync(join(dir, "ok"));
    busy = false;
    await look();
    await look();
    expect(starts()).toBe(1);
    const third = look();
    await until(() => starts() === 2);
    writeFileSync(join(dir, "ok"), "");
    await third;
  } finally {
    serve.stop();
  }
});

it("only a host with the web app follows jobs and keeps molq's service up", async () => {
  const dir = home();
  const { molq, starts } = molqServe(dir);
  const boot = async (services: string[], started: () => Promise<void>) => {
    const undo: (() => unknown)[] = [];
    const provided: string[] = [];
    const ctx = {
      storageDomain: { open: async () => ({ table: () => new MemoryTable(), close: async () => {} }) },
      get: () => undefined,
      provide: (name: string) => provided.push(name),
      effect: (execute: () => () => unknown) => undo.push(execute()),
      inject: (names: string[], callback: (ctx: unknown) => void) => { if (names.every((name) => services.includes(name))) callback(ctx); },
      logger: { warn: () => {}, info: () => {} },
    };
    await apply(ctx as never, { molq });
    await started();
    for (const run of undo.reverse()) await run();
    return provided;
  };
  expect(await boot([], async () => void (await tick(300)))).toEqual(["tackCompute"]);
  expect(starts()).toBe(0);
  await boot(["webApp"], () => until(() => starts() === 1));
});
