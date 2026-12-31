/** Validation plans end to end: controls, blind matrix, scales, regrading, claims and delivery, over the real compute service and a scripted molq. */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import * as plugin from "../../packages/taskforge/src/index.js";
import { solverSpec } from "../../packages/taskforge/src/solve/index.js";
import { stagePackageDigest } from "../../packages/taskforge/src/flow/digest.js";
import { verifySkillbank } from "../../packages/taskforge/src/flow/stage-inputs.js";
import { intakePrepare } from "../../packages/taskforge/src/flow/intake.js";
import { passed, requireQualityReview, terminalFiles, validationPlan } from "../../packages/taskforge/src/flow/validation.js";
import { modelMetrics } from "../../packages/taskforge/src/solve/plan.js";
import { writeJson, readJson, sha256File } from "../../packages/taskforge/src/shared/task.js";
import { packTrajectories, publishPrepare, publishFinalize } from "../../packages/taskforge/src/flow/publish.js";
import { IMAGE, config, headless, plannedTask, published, temp } from "../taskforge-fixtures.js";

describe("Tack validation plans", () => {
  it("validates both terminal outputs with the portable package and measured controls", async () => {
    const t = await plannedTask({ mode:"evaluation", models:["a"], repeats:1 },["terminal"],true);
    try {
      const frozen = published(t.task);
      const spec = solverSpec(t.cfg, t.task, frozen, "blind", headless, { harness:"codex", model:"a" }).spec;
      const execution = spec.execution as {units: {command: {argv:string[]}}[]};
      const script = execution.units[0]!.command.argv[2]!;
      execFileSync("bash", ["-n", "-c", script]);
      expect(script).toContain("resource.getrusage");
      expect(JSON.stringify(spec)).not.toMatch(/verifier-cases|solution\/|test\.sh/);
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      const report = t.report() as { controls: { score:number; peak_kib?:number }[]; attempts: { score:number }[] };
      expect(report.attempts[0]?.score).toBe(1);
      expect(report.controls.map((r) => r.score)).toEqual([0,0,1,0,1]);
      expect(report.controls[2]?.peak_kib).toBeGreaterThan(0);
      expect(report.controls[1]).toMatchObject({ timeout_sec:10 });
      expect(report.controls[2]).toMatchObject({ timeout_sec:30 });
      expect(t.compute.list()).toHaveLength(10);
      await t.decide("evaluation_complete");
      await plugin.exportTaskAtif(t.cfg, t.task);
      const packed = packTrajectories(t.task);
      const names = execFileSync("unzip", ["-Z1", String(packed.archive)], { encoding:"utf8" });
      expect(names).toContain("artifacts/outputs/count.txt");
      expect(names).toContain("artifacts/outputs/total.txt");
      expect(names).not.toMatch(/oracle|solution|verifier-cases|skillbank/);
    } finally { t.release(); }
  }, 180000);

  it("rejects malformed file names and oversized terminal cases", () => {
    for (const key of ["../outside","sub/file",".","..","/tmp/invalid","bad\n"]) {
      expect(() => terminalFiles({ files: { [key]: "bad" } })).toThrow();
    }
    expect(() => terminalFiles({files: {x:"x".repeat(1048576)}})).toThrow();
    expect(() => terminalFiles({files: {a:"x",A:"y"}})).toThrow();
  });

  for (const scenario of ["terminal-missing", "terminal-over"]) {
    it("withholds the verifier and blind jobs on " + scenario, async () => {
      const t = await plannedTask({ mode:"evaluation", models:["a"], repeats:1 },[scenario],true);
      try {
        await t.run();
        expect(await t.settle()).toContain(scenario === "terminal-over" ? "calibration_failed" : "repair_execution");
        expect(t.compute.list()).toHaveLength(1);
      } finally { t.release(); }
    });
  }

  it("matches the portable research-loop-v2 cases, including timeouts and missing answers", () => {
    const vectors = JSON.parse(readFileSync(new URL("../fixtures/research-loop-v2.json", import.meta.url), "utf8")) as {
      analysis_threshold: number; cases: { submitted: boolean; termination: string; score: number; passed: boolean; analysis: boolean }[];
    };
    for (const sample of vectors.cases) {
      expect(passed(sample, sample.score)).toBe(sample.passed);
      expect(passed(sample, sample.score, vectors.analysis_threshold)).toBe(sample.analysis);
    }
    const review = { reviewer: "a", science: "b", feasibility: "c", difficulty: "d", analysis: "e", evidence_id: "f" };
    const invalid = { attempts: vectors.cases.filter((r) => !r.submitted || r.termination !== "finished").map((r) => ({ ...r, status: "scored", reward: r.score })) };
    expect(() => requireQualityReview(review, invalid, "stale")).toThrow(/evidence_id/);
    expect(() => requireQualityReview(review, invalid, "f")).toThrow(/finished blind/);
  });

  it("checks the matrix before paying for jobs and counts only valid scores", () => {
    for (const overrides of [{ models: ["a", "a"] }, { concurrency: 17 }, { max_blind_rounds: 3 }, { attempts_per_model: 9 }, { max_trials: 5 }]) {
      expect(() => validationPlan({ mode: "evaluation", models: ["a"], ...overrides }, "author-and-validate")).toThrow();
    }
    const r = { id: "r", model: "a", mode: "blind" as const, batch: "x", version: 1, round: 1, elapsed_sec: 1, submitted: true, termination: "finished" };
    expect(modelMetrics("a", [
      { ...r, status: "scored", reward: 1 }, { ...r, status: "platform_failure" },
      { ...r, status: "scored", reward: 1, termination: "time_limit" },
    ], 2)).toMatchObject({ completed: 2, platform_failures: 1, passed: 1, timeouts: 1, pass_rate: 0.5, pass_at_k: { 1: 0.5, 2: 1 } });
  });

  it("reserves the entire evaluation budget up front", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a", "b"], max_core_seconds: 1500 }, []);
    try {
      expect(await t.run()).toMatchObject({ routing: "budget_exhausted", reason: expect.stringContaining("budget"), completed: 0 });
      expect(t.compute.list()).toHaveLength(0);
    } finally { t.release(); }
  });

  it("runs the empty, baseline and reference controls, rotates models and stops at the first score above threshold", async () => {
    const t = await plannedTask({ mode: "calibration", models: ["a", "b"], repeats: 1 }, ["0.6", "0.61"], true);
    try {
      expect(await t.run()).toMatchObject({ rounds: [{ control: "null" }] });
      expect(await t.settle()).toContain("needs_analysis");
      expect(t.report()).toMatchObject({ completed: 2, attempts: [{ model: "a" }, { model: "b" }], controls: [{ reward: 0 }, { reward: 0.2 }, { reward: 1 }] });
      expect(await t.decide("needs_analysis")).toMatchObject({ next_stage: "stage06-experience" });
      expect(t.compute.list()).toHaveLength(10);
    } finally { t.release(); }
  });

  it("requires the built image digest to match the task image before launching controls", async () => {
    const t = await plannedTask({ repeats: 1 }, [], true);
    try {
      const key = sha256File(join(t.root, "build", "Dockerfile"));
      writeJson(join(t.task, "work/images/builds", `${key}.json`), { image: IMAGE.replace("python", "other") });
      await expect(t.run()).rejects.toThrow(/taskforge_image/);
      expect(t.compute.list()).toHaveLength(0);
    } finally { t.release(); }
  });

  it("sends a failed control to review without paying for a blind solver", async () => {
    const t = await plannedTask({ repeats: 1 }, "1", true);
    try {
      await t.run();
      expect(await t.settle()).toContain("calibration_failed");
      expect(t.report()).toMatchObject({ completed: 0, reason: "empty submission earned credit" });
      expect(await t.decide("needs_review")).toMatchObject({ signal: "needs_review" });
      expect(t.compute.list()).toHaveLength(2);
    } finally { t.release(); }
  });

  it("regrades controls and a sealed blind answer, preserving the version and requiring fresh review", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], repeats: 1 }, ["1"], true);
    try {
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      await t.decide("evaluation_complete");
      const before = t.report() as { attempts: { solver_run: string }[]; core_seconds_reserved: number };
      const tests = join(t.dir, "fixed");
      cpSync(join(t.root, "tests"), tests, { recursive: true });
      writeFileSync(join(tests, "test.sh"), "# corrected-score");
      const repair = { tests, reason: "rounding", reviewer: "audit", evidence_id: (await t.call("taskforge_solve", { action: "status" })).evidence_id };
      const invoke = (changes = {}) => t.call("taskforge_solve", { action: "regrade", repair: { ...repair, ...changes } });
      await expect(invoke({ evidence_id: "old" })).rejects.toThrow(/stale/);
      await expect(invoke({ solution: "unrelated" })).rejects.toThrow(/requires only/);
      expect(t.compute.list()).toHaveLength(8);
      expect(await invoke()).toMatchObject({ regrading: true });
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.compute.list()).toHaveLength(12);
      expect(t.report()).toMatchObject({ completed: 1, core_seconds_reserved: before.core_seconds_reserved + 4 * 240,
        attempts: [{ reward: 0.5, score: 0.5, solver_run: before.attempts[0]!.solver_run, version: 1 }], models: [{ passed: 0 }] });
      const report = t.report() as { revisions: { archive: string }[] };
      const old = join(t.task, report.revisions[0]!.archive, "previous");
      expect(readJson(join(old, "trace/validation/evaluation.json"))).toEqual(before);
      expect(stagePackageDigest(join(old, "problems"))).toBe(t.digest);
      expect(() => publishPrepare(t.task, join(t.dir,"out"))).toThrow(/decision/);
      await t.decide("evaluation_complete");
      expect(await plugin.exportTaskAtif(t.cfg, t.task)).toMatchObject({ all_valid: true });
      expect(packTrajectories(t.task)).toMatchObject({ bytes: expect.any(Number) });
      const output = join(t.task, "artifacts/q1/v1/trace/validation/service/blind/round-01/artifacts/outputs/answer.txt");
      writeFileSync(output,"changed");
      writeFileSync(join(tests,"test.sh"),"# second correction");
      await expect(invoke({ evidence_id: (await t.call("taskforge_solve", { action: "status" })).evidence_id })).rejects.toThrow(/sealed submission/);
      expect(t.compute.list()).toHaveLength(12);
    } finally { t.release(); }
  });

  it("recovers a verifier failure without a second solver and rejects an over-budget repair", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], max_trials: 2 }, ["-1"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("repair_execution");
      const tests = join(t.dir, "fixed");
      cpSync(join(t.root, "tests"), tests, { recursive: true });
      writeFileSync(join(tests, "test.sh"), "# corrected-score");
      const invoke = async () => t.call("taskforge_solve", { action: "regrade", repair: {
        tests, reason: "verifier error", reviewer: "fixture", evidence_id: (await t.call("taskforge_solve", { action: "status" })).evidence_id,
      } });
      await invoke();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.report()).toMatchObject({ completed: 1, attempts: [{ score: 0.5 }] });
      expect(t.compute.list()).toHaveLength(3);
      await expect(invoke()).rejects.toThrow(/budget/);
      expect(t.compute.list()).toHaveLength(3);
    } finally { t.release(); }
  });

  it("advances only after a failed control and charges the previous size", async () => {
    const t = await plannedTask({ mode: "calibration", models: ["a"], repeats: 1, max_blind_rounds: 1 }, ["scale"], true);
    try {
      const larger = join(t.dir, "large");
      const biggest = join(t.dir, "biggest");
      for (const [i, path] of [larger, biggest].entries()) {
        mkdirSync(path);
        writeFileSync(join(path, "n.txt"), String(200 + i * 100));
      }
      const scales = [{ scale: 100, inputs: join(t.root, "environment/inputs") }, { scale: 200, inputs: larger }, { scale: 300, inputs: biggest }];
      await expect(t.call("taskforge_solve", { action: "run", scales: scales.slice(1) })).rejects.toThrow(/first scale/);
      expect(await t.call("taskforge_solve", { action: "run", scales })).toMatchObject({ started: true });
      writeFileSync(join(larger, "n.txt"), "ignored");
      expect(await t.settle()).toContain("blind_resisted");
      expect(t.report()).toMatchObject({ scale: 200, completed: 1, revisions: [{ scale: 100, kind: "scale", reason: "baseline exceeded 0.4" }],
        core_seconds_reserved: 2 * (130 + 180 + 130 + 180 + 300 + 720) });
      expect(t.compute.list()).toHaveLength(12);
      expect(readFileSync(join(t.root,"environment/inputs/n.txt"),"utf8")).toBe("200");
      await expect(t.call("taskforge_solve", { action:"run", scales })).rejects.toThrow(/locked/);
    } finally { t.release(); }
  });

  it("binds a versioned skill to the right task and detects changed files", async () => {
    const dir = temp("q-skill-");
    writeFileSync(join(dir,"paper.txt"),"Sum");
    const request = { schema_version: 1, artifact_root:join(dir,"work"), materials:[join(dir,"paper.txt")],
      execution: { mode:"author-and-validate", question_type:"optimization" },
      skillbank:[join(process.cwd(),"packages/taskforge/guidance/flow/skillbank/optimization-teacher/v9")] };
    const { task_dir: task } = await intakePrepare(request);
    const config = readJson<Record<string,unknown>>(join(task,"inputs/question-config.json"))!;
    verifySkillbank(task,config);
    expect(() => verifySkillbank(task,{...config,execution:{question_type:"method-selection"}})).toThrow(/question type/);
    writeFileSync(join(task,"skillbank/001-v9/review.md"),"changed");
    expect(() => verifySkillbank(task,config)).toThrow(/snapshot changed/);
  });

  it("sends private verifier cases directly to independent graders before any blind solver", async () => {
    const t = await plannedTask({ mode:"evaluation", models:["a"], repeats:1 }, ["cases"], true);
    try {
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      const report = t.report() as { controls: { control:string; score:number }[] };
      expect(report.controls.map((r) => [r.control, r.score])).toEqual([["null",0],["baseline",0.2],["reference",1],["case",0],["case",1]]);
      expect(t.compute.list()).toHaveLength(10);
      await t.decide("evaluation_complete");
      await plugin.exportTaskAtif(t.cfg, t.task);
      const packed = packTrajectories(t.task);
      const files = execFileSync("unzip", ["-Z1", String(packed.archive)], { encoding:"utf8" });
      expect(files).not.toMatch(/oracle|solution|verifier-cases|skillbank/);
    } finally { t.release(); }
  });

  it("stops on a verifier that rewards a malformed answer", async () => {
    const t = await plannedTask({ mode:"evaluation",models:["a"], repeats:1 },["bad-cases"],true);
    try {
      await t.run();
      expect(await t.settle()).toContain("calibration_failed");
      expect(t.report()).toMatchObject({ reason:"verifier case failed: wrong-shape", completed:0 });
      expect(t.compute.list()).toHaveLength(7);
    } finally { t.release(); }
  });

  it("collects an inverse-design argument, pauses the matrix and binds independent review", async () => {
    const t = await plannedTask({ mode:"evaluation", models:["a","b"], attempts_per_model:2 }, ["claim"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("needs_review");
      expect(t.compute.list()).toHaveLength(2);
      expect(t.report()).toMatchObject({ completed:0, models:[{mean_score:null,platform_failures:0},{mean_score:null,platform_failures:0}] });
      const decision = join(t.dir,"handoff.json");
      writeJson(decision,{action:"needs_review"});
      const result = await t.call("taskforge_blind",{action:"decide",decision});
      expect(result.evidence_id).toEqual(expect.any(String));
      const review = join(t.dir,"review.json");
      const verdict = { decision:"dismissed", reviewer:"domain reviewer", rationale:"unsupported bound",evidence_id:result.evidence_id };
      const invoke = (changes = {}) => {
        writeJson(review,{...verdict,...changes});
        return t.call("taskforge_blind",{action:"adjudicate",review});
      };
      await expect(invoke({reviewer:"a"})).rejects.toThrow(/independent/);
      await expect(invoke({score:1})).rejects.toThrow(/independent/);
      await expect(invoke({evidence_id:"old"})).rejects.toThrow(/stale/);
      const body = join(t.task,"artifacts/q1/v1/trace/validation/blind/round-01/impossibility/impossibility.md");
      const original = readFileSync(body,"utf8");
      writeFileSync(body,"changed");
      await expect(invoke()).rejects.toThrow(/files changed/);
      writeFileSync(body,original);
      expect(await invoke()).toMatchObject({signal:"adjudicated",decision:"dismissed"});
      await expect(invoke()).rejects.toThrow(/already adjudicated/);
      expect(() => packTrajectories(t.task)).toThrow();
      expect(await t.run()).toMatchObject({routing:"needs_review"});
      expect(t.compute.list()).toHaveLength(2);
    } finally { t.release(); }
  });

  it("fills the matrix after a platform failure, groups ATIF by model and rejects changed evidence", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a/b", "a:b"], attempts_per_model: 2 }, ["1", "-1", "0", "0", "1"]);
    try {
      expect(await t.run()).toMatchObject({ rounds: [{ model: "a/b" }, { model: "a:b" }] });
      await expect(t.run()).rejects.toThrow(/in progress/);
      expect(await t.settle()).toContain("repair_execution");
      await expect(t.decide("evaluation_complete")).rejects.toThrow();
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.report()).toMatchObject({ completed: 4, required: 4, models: [
        { model: "a/b", completed: 2, pass_rate: 0.5 }, { model: "a:b", completed: 2, platform_failures: 1 },
      ] });
      expect(await t.run()).toMatchObject({ routing: "evaluation_complete" });
      expect(t.compute.list()).toHaveLength(10);
      await expect(t.decide("evaluation_complete", false)).rejects.toThrow(/quality_review/);
      expect(await t.decide("evaluation_complete")).toMatchObject({ signal: "evaluation_complete" });
      expect(await plugin.exportTaskAtif(t.cfg, t.task)).toMatchObject({ all_valid: true });
      const candidate = join(t.dir, "candidate");
      const delivery = join(t.dir, "delivery");
      // A terminal score of 1.0 must survive the JSON round trip. Actual
      // changes to the reviewed decision must still invalidate the context.
      const prepared = publishPrepare(t.task, delivery);
      const contextPath = String(prepared.context);
      const context = readJson<{ terminal_validation: { decision: { score: number } } }>(contextPath)!;
      expect(context.terminal_validation.decision.score).toBe(1);
      context.terminal_validation.decision.score = 0;
      writeJson(contextPath, context);
      expect(() => publishFinalize(t.task, candidate, delivery)).toThrow(/context is stale/);
      publishPrepare(t.task, delivery);
      cpSync(t.root, candidate, { recursive: true });
      for (const name of ["instruction_ch.md", "instruction_en.md", "interpretation.md"]) writeFileSync(join(candidate, name), "Sum 1..N.");
      writeJson(join(t.task, "inputs/publish/editorial-review.json"), { decision: "accept", source_package_sha256: t.digest, candidate_package_sha256: stagePackageDigest(candidate), equivalence_review: "same", readability_review: "clear" });
      expect(publishFinalize(t.task, candidate, delivery)).toMatchObject({ signal: "published" });
      const file = "trajectories/model-002-a-b/attempt-001/trajectory.json";
      expect(existsSync(join(delivery, file))).toBe(true);
      expect(existsSync(join(delivery, "trace/validation/service"))).toBe(false);
      expect(readJson(join(delivery, "trajectories/model-001-a-b/attempt-002/result.json"))).toMatchObject({ model: "a/b", attempt: 2, score: 0, reward: 0, submitted: true, task_name: "t/sum", started_at: expect.any(String), finished_at: expect.any(String), trial_name: expect.any(String) });
      const archive = packTrajectories(t.task);
      const files = execFileSync("unzip", ["-Z1", String(archive.archive)], { encoding: "utf8" });
      expect(files).toContain("trajectories/model-001-a-b/attempt-002/artifacts/outputs/answer.txt");
      expect(files).not.toMatch(/solution\/|tests\/|logs\/|\.molq/);
      expect(() => packTrajectories(t.task)).toThrow(/already exists/);
      writeFileSync(join(t.task, "atif/v1", file), "{}");
      expect(() => publishFinalize(t.task, candidate, delivery)).toThrow(/changed after export/);
    } finally { t.release(); }
  });
});
