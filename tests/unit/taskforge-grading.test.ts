/**
 * What a grade is read from, and what becomes of a round whose verifier never
 * ran: only the verifier's own output counts, and the sealed submission waits
 * for another verifier instead of another solver.
 */
import { describe, expect, it } from "@rstest/core";
import { cpSync, existsSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { exportTaskAtif } from "../../packages/taskforge/src/index.js";
import { readJson, sha256File } from "../../packages/taskforge/src/shared/task.js";
import { roundResult, roundsRoot, type RoundResult } from "../../packages/taskforge/src/solve/index.js";
import { writeStage04Results } from "../../packages/taskforge/src/solve/service.js";
import { plannedTask } from "../taskforge-fixtures.js";

const blind = (task: string, index = 1) => join(roundsRoot(task, 1, "blind"), `round-0${index}`);
const evaluation = { mode: "evaluation", models: ["a"] };

describe("what a grade is read from", () => {
  it("takes nothing the solver wrote in the grader's or the host's name", async () => {
    const t = await plannedTask(evaluation, ["0"]);
    try {
      t.knobs({ forge: true, noVerifier: true });
      await t.run();
      expect(await t.settle()).toContain("repair_execution");
      const result = roundResult(blind(t.task))!;
      expect(result).toMatchObject({ status: "pending_verifier", package_digest: t.digest });
      expect(result.reward).toBeUndefined();
      for (const name of ["reward.txt", "usage.json"]) expect(existsSync(join(blind(t.task), name))).toBe(false);
      expect(existsSync(join(blind(t.task), "verification", "verifier"))).toBe(false);
      t.knobs({ forge: true });
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(roundResult(blind(t.task))).toMatchObject({ status: "scored", reward: 0 });
    } finally { t.release(); }
  });

  it("keeps each verifier's output in a directory of its own, and still reads rounds settled before that", async () => {
    const t = await plannedTask(evaluation, ["1"]);
    try {
      await t.run();
      await t.settle();
      const dir = blind(t.task);
      const run = roundResult(dir)!.verifier_run!;
      expect(readFileSync(join(dir, "verification", run, "verifier", "reward.txt"), "utf8")).toBe("1");
      const result = join(dir, "stage04-result.json");
      expect(readJson<{ diagnostics: string }>(result)!.diagnostics).toMatch(new RegExp(`verification/${run}$`));
      // The earlier layout: the output directly under verification/.
      const own = join(dir, "verification", run);
      for (const name of readdirSync(own)) renameSync(join(own, name), join(dir, "verification", name));
      rmSync(own, { recursive: true });
      writeStage04Results(t.task, 1);
      expect(readJson<{ diagnostics: string }>(result)!.diagnostics).toMatch(/verification$/);
      expect(await exportTaskAtif(t.cfg, t.task)).toMatchObject({ all_valid: true });
    } finally { t.release(); }
  });
});

describe("a verifier that did not run", () => {
  const repair = async (t: Awaited<ReturnType<typeof plannedTask>>) => {
    t.knobs({ noVerifier: true });
    await t.run();
    const notice = await t.settle();
    expect(roundResult(blind(t.task))).toMatchObject({ status: "pending_verifier", submission_sha256: expect.any(String), reason: expect.any(String) });
    return notice;
  };

  it("leaves the sealed submission to another verifier: no second solver, the same tests", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], attempts_per_model: 2, concurrency: 1 }, ["1", "0"]);
    try {
      const notice = await repair(t);
      expect(notice).toContain("sealed submission");
      const { solver_run, submission_sha256, core_seconds_reserved } = roundResult(blind(t.task))!;
      expect(t.compute.list()).toHaveLength(2);
      t.knobs({});
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(roundResult(blind(t.task))).toMatchObject({ status: "scored", reward: 1, solver_run, submission_sha256, package_digest: t.digest });
      // One verifier more, paid for: two solvers and three verifiers.
      expect(t.compute.list()).toHaveLength(5);
      expect(roundResult(blind(t.task))!.core_seconds_reserved).toBe(core_seconds_reserved! + 2 * 120);
      expect(t.report()).toMatchObject({ completed: 2 });
      expect(await t.decide("evaluation_complete")).toMatchObject({ signal: "evaluation_complete" });
    } finally { t.release(); }
  });

  it("does the same when the verifier was refused", async () => {
    const t = await plannedTask(evaluation, ["1"]);
    const submit = t.molq.submit.bind(t.molq);
    try {
      t.molq.submit = async (cluster, root, spec, key) => String((spec.scheduling as { name: string }).name).startsWith("q-verify")
        ? { ok: false, error: { kind: "INVALID_INPUT", message: "no room" } } : submit(cluster, root, spec, key);
      await t.run();
      expect(await t.settle()).toContain("no room");
      expect(roundResult(blind(t.task))).toMatchObject({ status: "pending_verifier" });
      t.molq.submit = submit;
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.compute.list().filter((job) => job.label.startsWith("q-blind"))).toHaveLength(1);
    } finally { t.release(); }
  });

  it("stays within the plan's budget", async () => {
    const t = await plannedTask({ ...evaluation, max_core_seconds: 1500 }, ["1"]);
    try {
      await repair(t);
      t.knobs({});
      expect(await t.run()).toMatchObject({ routing: "budget_exhausted" });
      expect(t.compute.list()).toHaveLength(2);
      expect(await t.decide("needs_review")).toMatchObject({ signal: "needs_review" });
    } finally { t.release(); }
  });

  it("keeps recorded scores in place when an earlier round is graded later", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a", "b"], concurrency: 2 }, ["1", "0"]);
    const submit = t.molq.submit.bind(t.molq);
    try {
      t.molq.submit = async (cluster, root, spec, key) => root.includes("round-01") && String((spec.scheduling as { name: string }).name).startsWith("q-verify")
        ? { ok: false, error: { kind: "INVALID_INPUT", message: "no room" } } : submit(cluster, root, spec, key);
      await t.run();
      await t.settle();
      expect(t.report()).toMatchObject({ completed: 1 });
      const recorded = readJson<{ round: number }>(join(blind(t.task, 2), "stage04-result.json"));
      expect(recorded).toMatchObject({ round: 1 });
      t.molq.submit = submit;
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(readJson(join(blind(t.task, 2), "stage04-result.json"))).toEqual(recorded);
      expect(readJson(join(blind(t.task, 1), "stage04-result.json"))).toMatchObject({ round: 2 });
      expect(await t.decide("evaluation_complete")).toMatchObject({ signal: "evaluation_complete" });
    } finally { t.release(); }
  });

  it("is not a defective grader, which asks for repaired tests", async () => {
    const t = await plannedTask(evaluation, ["-1"]);
    try {
      await t.run();
      const notice = await t.settle();
      expect(roundResult(blind(t.task))).toMatchObject({ status: "grading_failed" });
      expect(notice).toContain("regrade");
      expect(notice).not.toContain("sealed submission waits");
    } finally { t.release(); }
  });

  it("refuses a decision while rounds are still open", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], attempts_per_model: 2, concurrency: 1 }, ["1", "-1", "1"]);
    try {
      await t.run();
      await t.settle();
      await t.run();
      await expect(t.decide("needs_review")).rejects.toThrow(/still open/);
      await t.settle();
    } finally { t.release(); }
  });
});

describe("the reasoning effort of a plan", () => {
  it("is recorded in rounds and the report, and a repair keeps it whatever the configuration says now", async () => {
    const t = await plannedTask(evaluation, ["1"], false, { effort: "high" });
    try {
      await t.run();
      await t.settle();
      expect(roundResult(blind(t.task))).toMatchObject({ effort: "high" });
      expect(t.report()).toMatchObject({ attempts: [{ effort: "high" }] });
      t.cfg.solver.effort = "low";
      const tests = join(t.dir, "fixed");
      cpSync(join(t.root, "tests"), tests, { recursive: true });
      writeFileSync(join(tests, "test.sh"), "# corrected-score");
      await t.call("taskforge_solve", { action: "regrade", repair: { tests, reason: "rounding", reviewer: "audit", evidence_id: sha256File(join(t.task, "artifacts/q1/v1/trace/validation/evaluation.json")) } });
      const receipt = readJson<{ runtime: { effort: string } }>(join(t.task, "artifacts/q1/v1/trace/validation/service/tack-session.json"))!;
      expect(receipt.runtime.effort).toBe("high");
      expect(await t.settle()).toContain("evaluation_complete");
      expect((t.report() as { attempts: RoundResult[] }).attempts[0]).toMatchObject({ effort: "high", reward: 0.5 });
    } finally { t.release(); }
  });
});
