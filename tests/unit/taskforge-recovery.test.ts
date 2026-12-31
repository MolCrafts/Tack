/**
 * What a validation plan does when something goes wrong: a refused or cut-off
 * submission, a grader that exits non-zero, an exhausted budget, a refused
 * output; and that `tack web`'s own watcher carries a plan to its end.
 */
import { describe, expect, it } from "@rstest/core";
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { flowTasks } from "../../packages/taskforge/src/batch/lab.js";
import type { BatchRunner } from "../../packages/taskforge/src/batch/runner.js";
import { run as command } from "../../packages/taskforge/src/command.js";
import type { Source } from "../../packages/taskforge/src/flow/experience.js";
import { target } from "../../packages/taskforge/src/flow/reconstruct.js";
import { indexSources } from "../../packages/taskforge/src/flow/sources.js";
import { passed, validationPlan } from "../../packages/taskforge/src/flow/validation.js";
import { readJson, sha256File, writeJson } from "../../packages/taskforge/src/shared/task.js";
import { measuredRun, reportedRound, roundResult, roundsRoot, writeRound, type RoundResult } from "../../packages/taskforge/src/solve/index.js";
import { stagePackageDigest } from "../../packages/taskforge/src/flow/digest.js";
import { TaskforgeHost } from "../../packages/taskforge/src/web/service.js";
import { plannedTask, quality, taskWithPackage, temp } from "../taskforge-fixtures.js";

const blindRound = (task: string, index: number) => join(roundsRoot(task, 1, "blind"), `round-0${index}`);
const reportFile = (task: string) => join(task, "artifacts/q1/v1/trace/validation/evaluation.json");

describe("a plan in tack web", () => {
  it("is carried to its verdict by the host's own watcher", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a", "b"], concurrency: 1 }, ["1", "0"]);
    const warnings: string[] = [];
    const web = new TaskforgeHost({
      registry: join(t.dir, "home", "batches.json"), jobs: () => undefined, exists: async () => true, open: async () => undefined,
      logger: { warn: (message) => void warnings.push(message), info: () => {} },
      config: () => ({ ...t.cfg, watchSeconds: 0.02 }),
      runner: (manifest) => {
        let stop!: () => void;
        const stopped = new Promise<void>((resolve) => (stop = resolve));
        return { root: manifest.dir, host: t.host, state: { name: manifest.name, updatedAt: "now", items: {} }, run: () => stopped, stop: async () => stop() } as unknown as BatchRunner;
      },
    });
    try {
      await web.start(false);
      await web.run({ name: "b", dir: join(t.dir, "batch"), controller: { harness: "codex" }, items: [] });
      await t.run();
      await expect.poll(async () => {
        await t.compute.poll();
        return readJson<{ routing: string }>(reportFile(t.task))?.routing;
      }, { timeout: 15000, interval: 50 }).toBe("evaluation_complete");
      expect(t.report()).toMatchObject({ completed: 2, attempts: [{ model: "a", score: 1 }, { model: "b", score: 0 }] });
      expect(warnings).toEqual([]);
    } finally {
      await web.stopAll();
      t.release();
    }
  });
});

describe("plans with no way forward", () => {
  it("records an exhausted budget with the scored rounds, and lets a package at fault leave through Stage06", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], attempts_per_model: 2, concurrency: 1, max_trials: 2 }, ["1", "-1"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("repair_execution");
      const spent = await t.run();
      expect(spent).toMatchObject({ routing: "budget_exhausted", completed: 1, required: 2, reason: expect.stringContaining("budget") });
      expect(spent.next).toContain("validation_fault=true");
      expect(t.compute.list()).toHaveLength(4);
      await expect(t.decide("evaluation_complete")).rejects.toThrow(/does not match/);
      expect(await t.decide("needs_review")).toMatchObject({ signal: "needs_review" });
    } finally { t.release(); }
  });

  it("accepts a fault decision when no round was scored", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["-1"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("repair_execution");
      expect(await t.decide("needs_review")).toMatchObject({ signal: "needs_review" });
    } finally { t.release(); }
  });

  it("refuses the revision beyond max_versions before it is written", () => {
    const source = (max_versions: number) => ({
      task: temp("q-versions-"), revisionRoot: "artifacts/q1/v1", binding: { source_revision: "v1", question_id: "q1" },
      config: { execution: { mode: "validate-only" }, validation: { mode: "calibration", max_versions } },
    }) as unknown as Source;
    expect(() => target(source(1))).toThrow(/allows 1 versions/);
    expect(target(source(2))).toMatchObject({ revision: "v2" });
  });
});

describe("grading", () => {
  it("keeps the reward of a grader that exits non-zero", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["0"]);
    try {
      t.knobs({ verifierExit: 1 });
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.report()).toMatchObject({ completed: 1, attempts: [{ status: "scored", score: 0 }] });
    } finally { t.release(); }
  });

  for (const [name, knobs, reason] of [
    ["timed out", { verifierExit: 124 }, /timed out/],
    ["left no reward", { verifierExit: 1, noReward: true }, /test\.sh exited 1/],
  ] as const) {
    it(`takes no grade from a grader that ${name}`, async () => {
      const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1"]);
      try {
        t.knobs(knobs);
        await t.run();
        expect(await t.settle()).toContain("repair_execution");
        expect(roundResult(blindRound(t.task, 1))).toMatchObject({ status: "grading_failed", reason: expect.stringMatching(reason) });
      } finally { t.release(); }
    });
  }

  it("counts weights that add up to just below 1 as full marks", () => {
    const run = { submitted: true, termination: "finished" };
    expect(0.7 + 0.2 + 0.1).toBeLessThan(1);
    expect(passed(run, 0.7 + 0.2 + 0.1)).toBe(true);
    expect(passed(run, 0.99)).toBe(false);
  });
});

describe("submission", () => {
  it("records the round before asking for its job, and takes it back when the job is refused", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1"]);
    const submit = t.molq.submit.bind(t.molq);
    const during: (RoundResult | undefined)[] = [];
    try {
      t.molq.submit = async () => {
        during.push(roundResult(blindRound(t.task, 1)));
        return { ok: false, error: { kind: "UNAVAILABLE", message: "try later" } };
      };
      await expect(t.run()).rejects.toThrow(/try later/);
      expect(during).toMatchObject([{ status: "running", package_digest: t.digest, model: "a", attempt: 1 }]);
      expect(existsSync(blindRound(t.task, 1))).toBe(false);
      expect(t.report()).toMatchObject({ routing: "repair_execution", reason: expect.stringContaining("try later") });
      t.molq.submit = submit;
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
    } finally { t.release(); }
  });

  it("fills the slot again when the host stopped before the job was recorded", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1", "1"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      const { solver_run: _run, verifier_run: _verifier, reward: _reward, score: _score, ...first } = roundResult(blindRound(t.task, 1))!;
      // A second task's worth of evidence, cut off: the record is there and no job is.
      const cut = blindRound(t.task, 2);
      mkdirSync(cut);
      writeRound(cut, { ...first, round: 2, attempt: 2, status: "running" });
      expect(await t.run()).toMatchObject({ routing: "evaluation_complete" });
      expect(roundResult(cut)).toMatchObject({ status: "platform_failure", reason: expect.stringContaining("stopped while submitting") });
    } finally { t.release(); }
  });

  it("settles a round whose job was recorded but whose record had not been completed", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1"]);
    try {
      await t.run();
      const { solver_run, ...cut } = roundResult(blindRound(t.task, 1))!;
      writeRound(blindRound(t.task, 1), cut);
      expect(await t.settle()).toContain("evaluation_complete");
      expect(roundResult(blindRound(t.task, 1))).toMatchObject({ status: "scored", solver_run });
    } finally { t.release(); }
  });
});

describe("terminal-v1 submissions", () => {
  it("carries the reason of a refused output into the record and the report", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"], repeats: 1 }, ["terminal"], true);
    try {
      t.knobs({ rejected: { reason: "file name not allowed: .cache", files: [".cache", "total.txt"] } });
      await t.run();
      await t.settle();
      expect(t.report()).toMatchObject({ attempts: [{ submission_error: "file name not allowed: .cache", rejected_files: [".cache", "total.txt"] }] });
    } finally { t.release(); }
  });

  /** The guest script itself, with this machine in place of the container: its own Python and directories. */
  const python = spawnSync("python3", ["-c", "import platform; print(platform.python_version())"], { encoding: "utf8" });
  const guest = (probeDelay: string, shell: string) => {
    const dir = temp("q-guest-");
    const app = join(dir, "app");
    const job = join(dir, "job");
    for (const path of [join(app, "outputs"), job]) mkdirSync(path, { recursive: true });
    const probe = join(dir, "probe.json");
    writeJson(probe, { python: python.stdout.trim().split(".").slice(0, 2).join("."), commands: ["bash"], packages: [] });
    const script = measuredRun.replace('platform.system() != "Linux" or ', "").replace("/q-task/environment/probe.json", probe)
      .replaceAll("/app/", `${app}/`).replace("versions = {}\n", `versions = {}\n${probeDelay}\n`);
    const ran = spawnSync("python3", ["-I", "-c", script, shell.replaceAll("OUT", join(app, "outputs"))], { env: { ...process.env, RUN: job }, encoding: "utf8" });
    const [elapsed, rc] = readFileSync(join(job, "timing.txt"), "utf8").trim().split(" ").map(Number);
    return { status: ran.status, stderr: ran.stderr, elapsed, rc, usage: readJson<{ rejected: { reason: string; files: string[] } | null }>(join(job, "usage.json"))!, outputs: join(app, "outputs") };
  };

  it.skipIf(python.status !== 0)("times the solver without the environment check, and keeps its exit code when the output is refused", () => {
    const good = guest("time.sleep(1.5)", "echo 8 > OUT/total.txt");
    expect(good).toMatchObject({ status: 0, elapsed: 0, rc: 0, usage: { rejected: null } });
    expect(readFileSync(join(good.outputs, "total.txt"), "utf8")).toBe("8\n");
    const refused = guest("", "mkdir OUT/deep; echo 8 > OUT/deep/total.txt; exit 124");
    expect(refused).toMatchObject({ status: 124, rc: 124, usage: { rejected: { reason: "not a regular file: deep", files: ["deep/total.txt"] } } });
    expect(existsSync(join(refused.outputs, "deep"))).toBe(false);
    expect(guest("", "printf '\\377' > OUT/a.bin").usage.rejected).toEqual({ reason: "not UTF-8 text: a.bin", files: ["a.bin"] });
  });
});

describe("records", () => {
  it("shows a settled claim as completed and an answer awaiting its verifier as running", () => {
    const task = taskWithPackage(temp("q-journal-"));
    const base = { mode: "blind" as const, version: 1, batch: "b" };
    for (const [index, status] of ["claim", "pending_verifier"].entries()) {
      mkdirSync(blindRound(task, index + 1), { recursive: true });
      writeRound(blindRound(task, index + 1), { ...base, round: index + 1, status: status as RoundResult["status"], ...(status === "claim" && { reward: -1 }) });
    }
    expect(flowTasks(task).filter((item) => item.type === "stage04-blind")).toMatchObject([
      { status: "completed", reason: "impossibility claim" }, { status: "running" },
    ]);
  });

  it("keeps the model account and private diagnostics out of reports", () => {
    const round: RoundResult = { round: 1, mode: "blind", version: 1, batch: "b", status: "scored", reward: 1, account: "acct-7", reason: "private" };
    expect(reportedRound(round)).toEqual({ round: 1, mode: "blind", version: 1, batch: "b", status: "scored", reward: 1 });
  });

  it("rejects a misspelled plan key", () => {
    expect(() => validationPlan({ max_blind_round: 1 }, "author-and-validate")).toThrow(/unknown keys: max_blind_round/);
    expect(() => validationPlan({ workflow: "research-loop-v2", analysis_threshold: 0.6, hint_enabled: false }, "author-and-validate")).not.toThrow();
    expect(validationPlan({ max_author_reviews: 2 }, "author-and-validate")).not.toHaveProperty("max_author_reviews");
  });

  it("adjudicates a claim from the command line", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["claim"]);
    try {
      await t.run();
      expect(await t.settle()).toContain("needs_review");
      const { evidence_id } = await t.decide("needs_review").catch(async () => {
        const decision = join(t.dir, "claim.json");
        writeJson(decision, { action: "needs_review" });
        return t.call("taskforge_blind", { action: "decide", decision });
      });
      const review = join(t.dir, "review.json");
      const out: string[] = [];
      const adjudicate = async (id: unknown) => {
        writeJson(review, { decision: "dismissed", reviewer: "domain reviewer", rationale: quality.claim.argument.slice(0, 40), evidence_id: id });
        return command(["flow", "blind", "adjudicate", "--task-dir", t.task, "--review", review], { home: t.dir, out: (text: string) => void out.push(text), err: () => {} } as never);
      };
      expect(await adjudicate("old")).toBe(2);
      expect(out.join("")).toMatch(/stale/);
      expect(await adjudicate(evidence_id)).toBe(0);
      expect(out.join("")).toContain("adjudicated");
    } finally { t.release(); }
  });

  it("answers a refused intake as the stage's own reason, and names a missing pdftotext", async () => {
    const t = await plannedTask({ mode: "evaluation", models: ["a"] }, ["1"]);
    try {
      await expect(t.call("taskforge_intake", { action: "prepare", request: {} })).rejects.toThrow(/"ready":false/);
    } finally { t.release(); }
    const task = temp("q-pdf-");
    mkdirSync(join(task, "inputs/materials"), { recursive: true });
    writeFileSync(join(task, "inputs/materials/001-paper.pdf"), "%PDF");
    const path = process.env.PATH;
    process.env.PATH = task;
    try {
      await expect(indexSources(task, "author-only")).rejects.toThrow(/pdftotext is not installed/);
    } finally {
      process.env.PATH = path;
    }
  });
});
