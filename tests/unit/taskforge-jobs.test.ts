/**
 * What taskforge does with its jobs when compute, the disk or the host lets it
 * down: a submission molq has not confirmed, a job the ledger lost, an error
 * that comes back at every pass, a round that was archived meanwhile; and that
 * each of them ends with one notice.
 */
import { describe, expect, it } from "@rstest/core";
import { existsSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ComputeService, loadConfig as computeConfig, MemoryTable, Molq, type ComputeJob } from "../../packages/compute/src/index.js";
import { addNotice, allJobs, batchJobsOf, pendingNotices, runDirectory, saveJob, unhandledJobs, type JobRecord } from "../../packages/taskforge/src/shared/jobs.js";
import { useCompute } from "../../packages/taskforge/src/shared/molq.js";
import { readJson } from "../../packages/taskforge/src/shared/task.js";
import { roundResult, roundsRoot, startRounds, type RoundResult } from "../../packages/taskforge/src/solve/index.js";
import { serviceReady } from "../../packages/taskforge/src/solve/service.js";
import { SETTLE_ATTEMPTS, watchOnce } from "../../packages/taskforge/src/watch.js";
import { config, fakeMolq, headless, ledgerView, plannedTask, taskWithPackage, temp } from "../taskforge-fixtures.js";

const round = (task: string, index: number, mode: "blind" | "oracle" = "blind") => join(roundsRoot(task, 1, mode), `round-0${index}`);
const evaluation = { mode: "evaluation", models: ["a"] };

/** Pass until a notice comes, or `limit` passes went by without one. */
async function passes(t: { cfg: ReturnType<typeof config>; compute: ComputeService }, limit = 24) {
  const messages: string[] = [];
  const errors: string[] = [];
  for (let i = 0; i < limit && messages.length === 0; i++) {
    await t.compute.poll();
    errors.push(...(await watchOnce(t.cfg, (_, text) => messages.push(text) > 0, headless)).errors);
  }
  return { messages, errors };
}

/** A task of the manual service (no validation.mode) with its rounds started. */
async function manualTask(rounds = 1) {
  const dir = temp("q-manual-");
  const task = taskWithPackage(dir, rounds);
  const cfg = config(dir, "unused");
  const settings = computeConfig({ molq: fakeMolq(dir, "0.4") }, { TACK_HOME: join(dir, "home") });
  const molq = new Molq(() => settings);
  const compute = new ComputeService({ config: () => settings, molq, table: new MemoryTable<ComputeJob>(), logger: { warn: () => {} } });
  const release = useCompute(compute, async () => "dsh-session-1");
  serviceReady(cfg, task, { harness: "codex", model: "model-x" });
  const start = () => startRounds(cfg, { task, version: 1, mode: "blind", sessionId: "s1" }, headless);
  return { dir, task, cfg, compute, molq, release, start };
}

describe("submissions molq has not confirmed", () => {
  for (const byId of [true, false]) {
    it(`carries the round until the real reference arrives (${byId ? "a service that finds jobs by id" : "an older service"})`, async () => {
      const t = await plannedTask(evaluation, ["1"]);
      const ledger = ledgerView(t.compute, { byId });
      const release = useCompute(ledger.port, async () => "dsh-session-1");
      try {
        ledger.seen.hideNew = true;
        await t.run();
        const [job] = allJobs(t.cfg);
        const [listed] = t.compute.list();
        expect(job).toMatchObject({ runId: listed!.id, ref: { run_id: listed!.id }, facts: { state: "submitted", terminal: false } });
        expect(roundResult(round(t.task, 1))).toMatchObject({ status: "running", solver_run: listed!.id });
        const quiet = await passes(t, 2);
        expect(quiet).toEqual({ messages: [], errors: [] });
        ledger.seen.hideNew = false;
        ledger.hidden.clear();
        expect(await t.settle()).toContain("evaluation_complete");
        const settled = allJobs(t.cfg).find((item) => item.kind === "solver")!;
        expect(settled.runId).toBe(listed!.id);
        expect(settled.ref.run_id).toBe(listed!.ref!.run_id);
        expect(existsSync(runDirectory(settled))).toBe(true);
        expect(roundResult(round(t.task, 1))).toMatchObject({ status: "scored", reward: 1, solver_run: listed!.id });
        expect(t.compute.list()).toHaveLength(2);
      } finally { release(); t.release(); }
    });
  }
});

describe("jobs the compute ledger no longer has", () => {
  it("ends a lost solver as a platform failure, with one notice, and fills the slot again on request", async () => {
    const t = await plannedTask(evaluation, ["1", "1"]);
    const ledger = ledgerView(t.compute);
    const release = useCompute(ledger.port, async () => "dsh-session-1");
    try {
      await t.run();
      rmSync(runDirectory(allJobs(t.cfg)[0]!), { recursive: true });
      ledger.missing.add(t.compute.list()[0]!.id);
      const first = await passes(t);
      expect(first).toMatchObject({ messages: [expect.stringContaining("repair_execution")], errors: [] });
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "platform_failure", reason: expect.stringContaining("lost") });
      expect(unhandledJobs(t.cfg)).toEqual([]);
      expect((await passes(t, 2)).messages).toEqual([]);
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
    } finally { release(); t.release(); }
  });

  it("ends a lost verifier of a manual round as a grading failure, with one notice", async () => {
    const t = await manualTask();
    const ledger = ledgerView(t.compute);
    const release = useCompute(ledger.port, async () => "dsh-session-1");
    try {
      await t.start();
      await passes(t, 1);
      const verifier = allJobs(t.cfg).find((job) => job.kind === "verifier")!;
      rmSync(runDirectory(verifier), { recursive: true });
      ledger.missing.add(t.compute.list().find((job) => job.ref?.run_id === verifier.ref.run_id)!.id);
      const { messages, errors } = await passes(t);
      expect(errors).toEqual([]);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("needs_review");
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "grading_failed", reason: expect.stringContaining("lost") });
    } finally { release(); t.release(); }
  });

  it("tells the session of a lost computation", async () => {
    const t = await manualTask();
    try {
      saveJob(t.cfg, { runId: "gone", ref: { run_id: "gone" }, kind: "compute", task: t.task, projectRoot: t.task, name: "fit", submittedAt: "2026-12-01T00:00:00Z", sessionId: "s1", group: "g1", summary: {} });
      const { messages } = await passes(t);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("lost");
    } finally { t.release(); }
  });
});

describe("errors that come back", () => {
  it("ends the round after a bounded number of passes, with one notice", async () => {
    const t = await plannedTask(evaluation, ["1"]);
    try {
      await t.run();
      writeFileSync(join(t.root, "instruction.md"), "changed under the solver");
      const { messages, errors } = await passes(t, SETTLE_ATTEMPTS + 5);
      expect(messages).toHaveLength(1);
      expect(errors.length).toBeLessThanOrEqual(SETTLE_ATTEMPTS);
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "platform_failure", reason: expect.stringContaining("changed after publication") });
      expect(unhandledJobs(t.cfg)).toEqual([]);
      expect(await passes(t, 3)).toEqual({ messages: [], errors: [] });
    } finally { t.release(); }
  });

  it("stops asking for a verifier that is always refused", async () => {
    const t = await manualTask();
    const submit = t.molq.submit.bind(t.molq);
    let asked = 0;
    t.molq.submit = async (cluster, root, spec, key) => {
      if (!String((spec.scheduling as { name: string }).name).startsWith("q-verify")) return submit(cluster, root, spec, key);
      asked++;
      return { ok: false, error: { kind: "INVALID_INPUT", message: "no such image" } };
    };
    try {
      await t.start();
      const { messages } = await passes(t, SETTLE_ATTEMPTS + 5);
      expect(messages).toHaveLength(1);
      expect(messages[0]).toContain("no such image");
      expect(asked).toBeLessThanOrEqual(SETTLE_ATTEMPTS);
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "grading_failed" });
      expect(existsSync(join(round(t.task, 1), "artifacts", "outputs", "answer.txt"))).toBe(true);
      await passes(t, 2);
      expect(asked).toBeLessThanOrEqual(SETTLE_ATTEMPTS);
    } finally { t.release(); }
  });
});

describe("rounds that were archived meanwhile", () => {
  const scaled = async () => {
    const t = await plannedTask({ mode: "calibration", models: ["a"], repeats: 1, max_blind_rounds: 1 }, ["scale"], true);
    const larger = join(t.dir, "large");
    const { mkdirSync } = await import("node:fs");
    mkdirSync(larger);
    writeFileSync(join(larger, "n.txt"), "200");
    await t.call("taskforge_solve", { action: "run", scales: [{ scale: 100, inputs: join(t.root, "environment/inputs") }, { scale: 200, inputs: larger }] });
    return t;
  };

  it("never settles a stale job into the round that took its path", async () => {
    const t = await scaled();
    try {
      const old = allJobs(t.cfg)[0]!;
      const oldRound = roundResult(old.round!.dir)!;
      expect(old.round!.id).toEqual(expect.any(String));
      expect(oldRound.id).toBe(old.round!.id);
      expect(await t.settle()).toContain("blind_resisted");
      const before = readJson<RoundResult>(join(round(t.task, 1, "oracle"), "round.json"))!;
      expect(before.id).not.toBe(oldRound.id);
      saveJob(t.cfg, { ...old, runId: "stale", ref: { run_id: "stale" }, handled: false, facts: { state: "lost", terminal: true, exitCode: null } });
      const jobs = t.compute.list().length;
      expect(await passes(t, 2)).toEqual({ messages: [], errors: [] });
      expect(readJson(join(round(t.task, 1, "oracle"), "round.json"))).toEqual(before);
      expect(t.compute.list()).toHaveLength(jobs);
      expect(unhandledJobs(t.cfg)).toEqual([]);
    } finally { t.release(); }
  });

  it("goes on with the current plan when the host stopped between a change of scale and its first job", async () => {
    const t = await scaled();
    try {
      const report = join(t.task, "artifacts/q1/v1/trace/validation/evaluation.json");
      const lineage = join(t.task, "artifacts/q1/v1/trace/validation/lineage.json");
      for (let i = 0; i < 12 && !(readJson<{ changes: unknown[] }>(lineage)?.changes.length); i++) {
        await t.compute.poll();
        await watchOnce(t.cfg, () => true, headless);
      }
      expect(readJson<{ changes: unknown[] }>(lineage)!.changes).toHaveLength(1);
      // As it was at that moment: the package is the new one, no round and no report are there yet, and the last job is not marked.
      const jobs = allJobs(t.cfg).sort((a, b) => a.submittedAt.localeCompare(b.submittedAt));
      const started = jobs.at(-1)!;
      rmSync(join(t.cfg.stateDir, "jobs", `${started.runId}.json`));
      rmSync(roundsRoot(t.task, 1, "oracle"), { recursive: true });
      rmSync(report);
      const last = jobs.at(-2)!;
      expect(last.kind).toBe("verifier");
      saveJob(t.cfg, { ...last, handled: false });
      expect(await t.settle()).toContain("blind_resisted");
    } finally { t.release(); }
  });

  it("binds records written before rounds had ids by their package and run", async () => {
    const t = await plannedTask(evaluation, ["1"]);
    try {
      await t.run();
      const { id: _id, ...old } = roundResult(round(t.task, 1))!;
      writeFileSync(join(round(t.task, 1), "round.json"), JSON.stringify(old));
      const [job] = allJobs(t.cfg);
      const { id: _roundId, ...ref } = job!.round!;
      saveJob(t.cfg, { ...job!, round: ref } as JobRecord);
      expect(await t.settle()).toContain("evaluation_complete");
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "scored" });
    } finally { t.release(); }
  });
});

describe("notices", () => {
  const files = (dir: string) => readdirSync(join(dir, "notices"));

  it("is written before the verdict and only once, whichever of the two a stop cut off", async () => {
    const t = await manualTask();
    try {
      await t.start();
      const { messages } = await passes(t);
      expect(messages).toHaveLength(1);
      const verifier = batchJobsOf(t.cfg, t.task, allJobs(t.cfg)[0]!.round!.batch).find((job) => job.kind === "verifier")!;
      const verdicts = join(t.task, "artifacts/q1/v1/trace/validation/service/verdicts");
      for (const name of readdirSync(verdicts)) rmSync(join(verdicts, name));
      saveJob(t.cfg, { ...verifier, handled: false });
      expect(await passes(t, 2)).toEqual({ messages: [], errors: [] });
      expect(files(t.cfg.stateDir)).toHaveLength(1);
      expect(readdirSync(verdicts)).toHaveLength(2);
    } finally { t.release(); }
  });

  it("counts as delivered once the session took it, is not sent twice meanwhile, and is offered again when it was refused", async () => {
    const dir = temp("q-notice-");
    const cfg = config(dir, "unused");
    addNotice(cfg, "s1", "/task", "ended");
    const answers: ((taken: boolean) => void)[] = [];
    const notify = () => new Promise<boolean>((resolve) => answers.push(resolve));
    const settle = () => new Promise((resolve) => setTimeout(resolve, 5));
    await watchOnce(cfg, notify, headless);
    await watchOnce(cfg, notify, headless);
    expect(answers).toHaveLength(1);
    expect(pendingNotices(cfg)).toHaveLength(1);
    answers[0]!(false);
    await settle();
    await watchOnce(cfg, notify, headless);
    expect(answers).toHaveLength(2);
    answers[1]!(true);
    await settle();
    expect(pendingNotices(cfg)).toEqual([]);
  });

  it("needs no record of a handled job or a delivered notice again", async () => {
    const t = await manualTask();
    try {
      await t.start();
      await passes(t);
      for (const kind of ["jobs", "notices"]) for (const name of readdirSync(join(t.cfg.stateDir, kind))) rmSync(join(t.cfg.stateDir, kind, name));
      expect(await passes(t, 2)).toEqual({ messages: [], errors: [] });
      expect(roundResult(round(t.task, 1))).toMatchObject({ status: "scored" });
      await expect(t.start()).rejects.toThrow(/count must be/);
    } finally { t.release(); }
  });
});
