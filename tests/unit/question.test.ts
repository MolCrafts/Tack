/**
 * `@tack/question` without a cluster or a model: task and Harbor package rules,
 * job specs (what a solver can and cannot see; nothing of Tack in a job), the
 * reward / platform-failure / routing rules, reviews and the inquiry record,
 * and the whole solver → verifier → verdict → notice chain against a scripted
 * molq CLI.
 */
import { describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarness, CodexHarness, Host, type ToolDefinition } from "../../packages/harness/src/index.js";
import * as plugin from "../../packages/question/src/index.js";
import { parseConfig, type QuestionConfig } from "../../packages/question/src/shared/config.js";
import { checkPackage, createTask, freezePackage, newVersion, packageDir, reopenPackage, verifyFrozen } from "../../packages/question/src/shared/task.js";
import { solverSpec, verifierSpec, type Headless } from "../../packages/question/src/solve/index.js";
import { batchVerdict, platformFailure, readReward, saveReview } from "../../packages/question/src/grade/index.js";
import { stage04Results } from "../../packages/question/src/solve/service.js";
import { watchOnce } from "../../packages/question/src/watch.js";
import { imageBuildNote } from "../../packages/question/src/author/tools.js";
import { bundleFor, guidanceRoot, reviewQuestions } from "../../packages/question/src/shared/guidance.js";
import { accountKey, resolveAccount } from "../../packages/question/src/shared/accounts.js";

const IMAGE = `registry.example/base/python@sha256:${"a".repeat(64)}`;
const headless: Headless = (harness, spec) => (harness === "codex" ? new CodexHarness() : new ClaudeCodeHarness()).headless(spec);

function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

/** A fake `molq`: submit creates the run directory with scripted outputs; status says succeeded. */
function fakeMolq(dir: string, reward = "0.4"): string {
  const path = join(dir, "molq");
  writeFileSync(path, `#!/usr/bin/env node
const fs = require("node:fs"), path = require("node:path"), crypto = require("node:crypto");
const args = process.argv.slice(2);
const read = (v) => JSON.parse(fs.readFileSync(v.slice(1), "utf8"));
const out = (result) => { console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result })); process.exit(0); };
if (args[0] === "job" && args[1] === "submit") {
  const root = args[args.indexOf("--project-root") + 1];
  const spec = read(args[args.indexOf("--spec") + 1]);
  const id = crypto.randomUUID().replace(/-/g, "");
  const run = path.join(root, ".molq", "jobs", id);
  fs.mkdirSync(run, { recursive: true });
  fs.writeFileSync(path.join(${JSON.stringify(dir)}, "spec-" + id + ".json"), JSON.stringify(spec));
  const name = spec.scheduling.name;
  if (name.startsWith("q-verify")) { fs.mkdirSync(path.join(run, "verifier"), { recursive: true }); fs.writeFileSync(path.join(run, "verifier", "reward.txt"), ${JSON.stringify(reward)}); fs.writeFileSync(path.join(run, "verifier.json"), '{"exit_code":0}'); }
  else if (name.startsWith("q-blind") || name.startsWith("q-oracle")) {
    const mode = name.startsWith("q-oracle") ? "oracle" : "blind";
    fs.writeFileSync(path.join(run, "solver.json"), JSON.stringify({ exit_code: 0, elapsed_sec: 42, termination: "finished", mode }));
    fs.mkdirSync(path.join(run, "artifacts", "outputs"), { recursive: true });
    fs.writeFileSync(path.join(run, "artifacts", "outputs", "answer.txt"), "5050");
    fs.mkdirSync(path.join(run, "logs", "agent"), { recursive: true });
    fs.writeFileSync(path.join(run, "logs", "agent", "codex.jsonl"), '{"type":"thread.started"}\\n{"type":"turn.completed"}\\n');
  } else fs.writeFileSync(path.join(run, "stdout"), "computed\\n");
  out({ ref: { run_id: id, project_root: root, cluster: args[2] }, snapshot: { state: "queued", terminal: false } });
}
if (args[0] === "job" && args[1] === "status") out({ snapshots: [{ state: "succeeded", terminal: true, exit_code: 0, native_diagnostic: { cleanup_verified: true } }] });
console.log(JSON.stringify({ error: { code: -32000, message: "unsupported", data: { kind: "INVALID_INPUT", message: "unsupported " + args.join(" ") } } }));
process.exit(1);
`);
  chmodSync(path, 0o755);
  return path;
}

function config(dir: string, molq: string): QuestionConfig {
  const secrets = join(dir, "secret.env");
  writeFileSync(secrets, "MODEL_KEY=sk-test-secret\n");
  const binary = join(dir, "codex-bin");
  writeFileSync(binary, "");
  return parseConfig({
    stateDir: join(dir, "state"), molq, molqImage: "true", cluster: "test-cluster", imagePreparer: "test",
    jobEnv: { HTTPS_PROXY: "http://proxy.example:1" }, defaultImage: IMAGE,
    solver: { harness: "codex", model: "model-x", provider: { baseUrl: "https://models.example/v1", apiKeyEnv: "MODEL_KEY" }, secretEnvFiles: [secrets], cliBinaries: { codex: binary } },
    watchSeconds: 1,
  });
}

/** A task with one complete, frozen package. */
function taskWithPackage(dir: string, rounds = 3): string {
  const material = join(dir, "paper.txt");
  writeFileSync(material, "sum of 1..100 is 5050\n");
  const task = join(dir, "task");
  createTask({ dir: task, id: "t", scope: "author-and-validate", materials: [material], blind: { rounds, timeout_sec: 600 } }, { threshold: 0.6 });
  const version = newVersion(task);
  const root = packageDir(task, version);
  writeFileSync(join(root, "instruction.md"), "Sum 1..N.\n");
  mkdirSync(join(root, "environment", "inputs"), { recursive: true });
  writeFileSync(join(root, "environment", "inputs", "n.txt"), "100\n");
  writeFileSync(join(root, "tests", "test.sh"), "echo 1 > /logs/verifier/reward.txt\n");
  writeFileSync(join(root, "tests", "reference.txt"), "the hidden reference value is 5050, with enough text to count as content\n");
  writeFileSync(join(root, "solution", "solve.sh"), "echo 5050 > /app/outputs/answer.txt\n");
  writeFileSync(join(root, "task.toml"), `schema_version = "1.3"\nartifacts = [{source = "/app/outputs", destination = "outputs"}]\n[task]\nname = "t/sum"\n[environment]\nworkdir = "/app"\ndocker_image = "${IMAGE}"\ncpus = 2\nmemory_mb = 2048\n[agent]\ntimeout_sec = 600\n[verifier]\nenvironment_mode = "separate"\ntimeout_sec = 120\n`);
  return task;
}

describe("image builds", () => {
  it("tells the author what a Dockerfile must set to reach the network, from the config", () => {
    const cfg = parseConfig({ imageBuild: { env: { HTTPS_PROXY: "http://proxy.example:1" }, packageIndex: "http://pypi.example/simple/" } });
    const note = imageBuildNote(cfg);
    expect(note).toContain('ENV HTTPS_PROXY="http://proxy.example:1"');
    expect(note).toContain("--index-url http://pypi.example/simple/ --trusted-host pypi.example");
    expect(imageBuildNote(parseConfig({}))).not.toContain("ENV");
  });
});

describe("model accounts", () => {
  it("solver jobs run on the account the config names now; a wagent account resolves from wagent's registry", () => {
    const dir = temp("q-accounts-");
    const base = config(dir, "true");
    writeFileSync(join(dir, "a.token"), "tok-a\n");
    const wagent = join(dir, "wagent");
    mkdirSync(join(wagent, "credentials"), { recursive: true });
    writeFileSync(join(wagent, "credentials", "codex-b.token"), "tok-b\n");
    writeFileSync(join(wagent, "workspace.json"), JSON.stringify({ accounts: [
      { id: "codex-b", kind: "codex", mode: "api", provider: "will", endpoint: "http://b.example/v1" },
      { id: "codex-main", kind: "codex", mode: "subscription" },
    ] }));
    process.env.WAGENT_STATE_DIR = wagent;
    try {
      const task = taskWithPackage(dir);
      const explicit = parseConfig({ ...base, solver: { ...base.solver, account: { id: "a", endpoints: { codex: "http://a.example/v1" }, tokenFile: join(dir, "a.token") } } });
      const first = solverSpec(explicit, task, freezePackage(task, 1), "blind", headless, { harness: "codex", model: "model-x" });
      expect(first.account).toBe("a");
      expect((first.spec.execution as { container: { env: Record<string, string> } }).container.env.MODEL_API_KEY).toBe("tok-a");
      expect(JSON.stringify(first.summary)).not.toContain("tok-a");
      expect(JSON.stringify(first.spec).toLowerCase()).not.toMatch(/tack/);
      // The operator switches the config to a wagent account: the next round uses it.
      const switched = parseConfig({ ...base, solver: { ...base.solver, account: { wagent: "codex-b" } } });
      const second = solverSpec(switched, task, verifyFrozen(task, 1), "blind", headless, { harness: "codex", model: "model-x" });
      expect(second.account).toBe("wagent:codex-b");
      expect((second.spec.execution as { container: { env: Record<string, string> } }).container.env.MODEL_API_KEY).toBe("tok-b");
      expect(resolveAccount({ wagent: "codex-b" }, "codex")).toMatchObject({ baseUrl: "http://b.example/v1", gateway: true });
      expect(resolveAccount({ wagent: "codex-main" }, "codex")).toBeUndefined();
      expect(() => resolveAccount({ wagent: "codex-b" }, "claude-code")).toThrow(/not for claude-code/);
      expect(accountKey({ wagent: "codex-b" })).not.toBe(accountKey({ wagent: "codex-main" }));
    } finally {
      delete process.env.WAGENT_STATE_DIR;
    }
  });
});

describe("tasks and Harbor packages", () => {
  it("checks structure, refuses grader content visible to the solver, freezes, detects change and reopens", () => {
    const task = taskWithPackage(temp("q-task-"));
    expect(checkPackage(task, 1)).toMatchObject({ ok: true, problems: [] });
    const root = packageDir(task, 1);
    writeFileSync(join(root, "environment", "leak.txt"), readFileSync(join(root, "tests", "reference.txt")));
    expect(checkPackage(task, 1).problems.join(" ")).toMatch(/environment\/leak.txt is identical to tests\/reference.txt/);
    writeFileSync(join(root, "environment", "leak.txt"), "public note only, distinct from the reference file in tests\n");
    writeFileSync(join(root, "task.toml"), readFileSync(join(root, "task.toml"), "utf8").replace(`docker_image = "${IMAGE}"`, 'docker_image = "python:3.11"').replace('environment_mode = "separate"', 'environment_mode = "shared"'));
    expect(checkPackage(task, 1).problems.join(" ")).toMatch(/digest reference.*environment_mode must be "separate"/s);
    writeFileSync(join(root, "task.toml"), readFileSync(join(root, "task.toml"), "utf8").replace('docker_image = "python:3.11"', `docker_image = "${IMAGE}"`).replace('environment_mode = "shared"', 'environment_mode = "separate"'));
    const frozen = freezePackage(task, 1);
    expect(verifyFrozen(task, 1).digest).toBe(frozen.digest);
    chmodSync(join(root, "instruction.md"), 0o644);
    writeFileSync(join(root, "instruction.md"), "changed\n");
    expect(() => verifyFrozen(task, 1)).toThrow(/changed after it was frozen/);
    expect(reopenPackage(task, 1, "fix the statement")).toMatchObject({ reopened: 1, previous_digest: frozen.digest });
    expect(() => verifyFrozen(task, 1)).toThrow(/not frozen/);
    expect(freezePackage(task, 1).digest).not.toBe(frozen.digest);
  });
});

describe("job specs", () => {
  it("mounts the configured official Codex code-mode companion beside its CLI", () => {
    const dir = temp("q-code-mode-host-");
    const task = taskWithPackage(dir);
    const cfg = config(dir, "molq");
    const companion = join(dir, "codex-code-mode-host");
    writeFileSync(companion, "official-companion-fixture");
    cfg.solver.cliBinaries["codex-code-mode-host"] = companion;
    const plan = solverSpec(cfg, task, freezePackage(task, 1), "blind", headless, { harness: "codex", model: "model-x" });
    const container = (plan.spec.execution as { container: { mounts: { source: string; target: string; read_only: boolean }[] } }).container;
    expect(container.mounts).toContainEqual({ source: companion, target: "/q-agent/bin/codex-code-mode-host", read_only: true });
    expect(container.mounts.some(mount => mount.source.includes("/tests") || mount.source.includes("/solution"))).toBe(false);
  });

  it("archives transcripts and submissions without Codex process-local arg0 links", () => {
    const dir = temp("q-log-staging-");
    const task = taskWithPackage(dir);
    const cfg = config(dir, "molq");
    const plan = solverSpec(cfg, task, freezePackage(task, 1), "blind", headless, { harness: "codex", model: "model-x" });
    const script = (plan.spec.execution as { units: { command: { argv: string[] } }[] }).units[0]!.command.argv[2]!;
    const source = join(dir, "source", "agent");
    const outputs = join(dir, "outputs");
    const run = join(dir, "run");
    mkdirSync(join(source, "tmp", "arg0-linux", "codex-test"), { recursive: true });
    mkdirSync(join(source, "sessions"), { recursive: true });
    mkdirSync(outputs, { recursive: true });
    mkdirSync(run);
    writeFileSync(join(source, "codex.jsonl"), '{"type":"turn.completed"}\n');
    writeFileSync(join(source, "sessions", "rollout.jsonl"), '{"type":"session_meta"}\n');
    writeFileSync(join(outputs, "submission.json"), '{"answer":42}\n');
    symlinkSync(cfg.solver.cliBinaries.codex!, join(source, "tmp", "arg0-linux", "codex-test", "apply_patch"));
    symlinkSync("/etc/hostname", join(outputs, "escape"));
    const collection = script.slice(script.indexOf('mkdir -p "$RUN/artifacts"'), script.indexOf('if [ "$rc"'))
      .replaceAll("cp -a /logs/agent", `cp -a ${source}`).replaceAll("/app/outputs", outputs);
    execFileSync("bash", ["-c", collection], { env: { ...process.env, RUN: run } });
    expect(readFileSync(join(run, "logs", "agent", "codex.jsonl"), "utf8")).toContain("turn.completed");
    expect(readFileSync(join(run, "logs", "agent", "sessions", "rollout.jsonl"), "utf8")).toContain("session_meta");
    expect(readFileSync(join(run, "artifacts", "outputs", "submission.json"), "utf8")).toContain("42");
    expect(existsSync(join(run, "logs", "agent", "tmp"))).toBe(false);
    expect(existsSync(join(run, "artifacts", "outputs", "escape"))).toBe(false);
    expect(readFileSync(join(run, "removed-links.txt"), "utf8")).toContain("escape");
    expect(existsSync(join(source, "tmp", "arg0-linux", "codex-test", "apply_patch"))).toBe(true);
  });

  it("a blind solver sees the statement and environment only, runs the official CLI, and carries nothing of Tack", () => {
    const dir = temp("q-spec-");
    const task = taskWithPackage(dir);
    const frozen = freezePackage(task, 1);
    const cfg = config(dir, "molq");
    const plan = solverSpec(cfg, task, frozen, "blind", headless, { harness: "codex", model: "model-x" });
    const container = (plan.spec.execution as { container: { image: string; mounts: { source: string; target: string }[]; env: Record<string, string> } }).container;
    expect(container.image).toBe(IMAGE);
    const targets = container.mounts.map((mount) => mount.target);
    expect(targets).toEqual(["/q-task/environment", "/q-task/instruction.md", "/q-agent/bin/codex"]);
    expect(container.mounts.some((mount) => mount.source.includes("/tests") || mount.source.includes("/solution"))).toBe(false);
    expect(container.env.MODEL_KEY).toBe("sk-test-secret");
    expect(container.env.HTTPS_PROXY).toBe("http://proxy.example:1");
    const script = (plan.spec.execution as { units: { command: { argv: string[] } }[] }).units[0]!.command.argv[2]!;
    expect(script).toContain("/q-agent/bin/codex exec");
    expect(script).toContain("timeout -k 30 600");
    expect(JSON.stringify(plan.spec).toLowerCase()).not.toMatch(/tack/);
    expect(JSON.stringify(plan.summary)).not.toContain("sk-test-secret");
    const oracle = solverSpec(cfg, task, frozen, "oracle", headless, { harness: "codex", model: "model-x" });
    expect(JSON.stringify(oracle.spec)).toContain("/q-task/solution");
    expect(JSON.stringify(oracle.spec)).not.toContain("sk-test-secret");
    const verifier = verifierSpec(cfg, task, frozen, join(task, "blind", "v1", "blind", "round-01"));
    const vmounts = (verifier.spec.execution as { container: { mounts: { target: string }[]; env: Record<string, string> } }).container;
    expect(vmounts.mounts.map((mount) => mount.target)).toEqual(["/q-task/environment", "/tests", "/q-submission"]);
    expect(vmounts.env.MODEL_KEY).toBeUndefined();
  });
});

describe("grading rules", () => {
  it("reads rewards, separates platform failures from scientific results, and routes batches", () => {
    const dir = temp("q-grade-");
    mkdirSync(join(dir, "v"), { recursive: true });
    writeFileSync(join(dir, "v", "reward.txt"), "0.75\n");
    expect(readReward(join(dir, "v"))).toEqual({ reward: 0.75 });
    writeFileSync(join(dir, "v", "reward.txt"), "1.5");
    expect(readReward(join(dir, "v")).reason).toMatch(/outside/);
    const run = join(dir, "run");
    expect(platformFailure(run, { mode: "blind" })).toMatch(/did not start/);
    mkdirSync(join(run, "logs", "agent"), { recursive: true });
    writeFileSync(join(run, "logs", "agent", "codex.jsonl"), '{"type":"turn.started"}\n{"type":"turn.failed","error":{"message":"You have hit your usage limit."}}\n');
    expect(platformFailure(run, { mode: "blind", termination: "finished" })).toMatch(/usage limit/);
    expect(platformFailure(run, { mode: "blind", termination: "time_limit" })).toBeUndefined();
    writeFileSync(join(run, "logs", "agent", "codex.jsonl"), '{"type":"turn.completed"}\n');
    expect(platformFailure(run, { mode: "blind" })).toBeUndefined();

    const task = taskWithPackage(temp("q-route-"), 2);
    const write = (round: number, value: Record<string, unknown>) => {
      const roundDir = join(task, "blind", "v1", "blind", `round-0${round}`);
      mkdirSync(roundDir, { recursive: true });
      writeFileSync(join(roundDir, "round.json"), JSON.stringify({ round, mode: "blind", version: 1, batch: "b1", ...value }));
    };
    write(1, { status: "scored", reward: 0.3 });
    write(2, { status: "platform_failure", reason: "model" });
    expect(batchVerdict(task, 1, "blind", "b1")).toMatchObject({ routing: "continue_blind", valid_rounds: 1, total_valid_rounds: 1 });
    write(2, { status: "scored", reward: 0.5 });
    expect(batchVerdict(task, 1, "blind", "b1")).toMatchObject({ routing: "blind_resisted", max: 0.5 });
    write(2, { status: "scored", reward: 0.61 });
    expect(batchVerdict(task, 1, "blind", "b1")!.routing).toBe("needs_analysis");
    write(2, { status: "grading", reward: undefined });
    expect(batchVerdict(task, 1, "blind", "b1")).toBeUndefined();
  });

  it("asks the flow's own review questions and requires substantive answers to every one", () => {
    const task = taskWithPackage(temp("q-review-"));
    const questions = reviewQuestions("whole_question", task);
    expect(questions).toEqual(JSON.parse(readFileSync(join(guidanceRoot(), "contracts", "review-questions.json"), "utf8")));
    expect(reviewQuestions("success", task)).toEqual(JSON.parse(readFileSync(join(guidanceRoot(), "q_experience", "skill", "questions.json"), "utf8")));
    expect(() => saveReview(task, { kind: "whole_question", subject: "v1", answers: [{ question: 1, answer: "fine" }] })).toThrow(/missing or too short: 1, 2, 3/);
    const long = "The submissions show the solver ran the method and the grader recomputed it; see blind/v1/blind/round-01/artifacts.";
    expect(saveReview(task, { kind: "whole_question", subject: "v1", answers: questions.map((_, index) => ({ question: index + 1, answer: long })), decision: "publish" })).toMatchObject({ kind: "whole_question", decision: "publish" });
  });

  it("binds a question type by copying its TaskFoundry skillbank into the task, verbatim", () => {
    const dir = temp("q-bind-");
    const material = join(dir, "paper.txt");
    writeFileSync(material, "text\n");
    const file = createTask({ dir: join(dir, "task"), id: "t", scope: "author", question_type: "optimization", materials: [material] }, { threshold: 0.6 });
    expect(file.skill).toMatchObject({ question_type: "optimization", bundle_id: "optimization-teacher", revision: "v9", root: "skillbank" });
    const source = bundleFor("optimization").dir;
    for (const name of ["SKILL.md", "common.md", "scoring.md", "review.md", "questions/brief.json", "questions/reconstruction.json"]) {
      expect(readFileSync(join(dir, "task", "skillbank", name), "utf8")).toBe(readFileSync(join(source, name), "utf8"));
    }
    expect(reviewQuestions("reconstruction", join(dir, "task"))).toEqual(JSON.parse(readFileSync(join(source, "questions", "reconstruction.json"), "utf8")));
    expect(() => bundleFor("no-such-type")).toThrow(/no skillbank/);
  });
});

describe("Stage04 execution service", () => {
  it("numbers scored rounds as scientific rounds, gives a platform failure the next number, and stops at an unsettled round", () => {
    const base = { mode: "blind" as const, version: 1, batch: "b1", package_digest: "d" };
    const results = stage04Results([
      { ...base, round: 1, status: "platform_failure", solver_run: "r1", reason: "no log" },
      { ...base, round: 2, status: "scored", reward: 0.4, termination: "finished", elapsed_sec: 42, solver_run: "r2" },
      { ...base, round: 3, status: "scored", reward: 0.2, termination: "time_limit", elapsed_sec: 640, solver_run: "r3" },
      { ...base, round: 4, status: "grading_failed", solver_run: "r4" },
      { ...base, round: 5, status: "scored", reward: 0.9, termination: "finished", elapsed_sec: 10, solver_run: "r5" },
    ], "tack-s", "d", 600);
    expect(results.map((item) => [item.index, item.result.round, item.result.status])).toEqual([[0, 1, "platform_failure"], [1, 1, "completed"], [2, 2, "completed"]]);
    expect(results[1]!.result).toMatchObject({ score: 0.4, termination: "finished", execution_id: "r2", service_session_id: "tack-s", package_sha256: "d", solver_context: "fresh" });
    // A time-limited attempt's wall clock includes the kill grace; the record carries the locked limit.
    expect(results[2]!.result).toMatchObject({ termination: "time_limit", elapsed_sec: 600 });
  });
});

describe("plugin on the Tack host", () => {
  it("registers its tools, instructions and the answerer role, and keeps the inquiry order", async () => {
    const dir = temp("q-plugin-");
    const host = new Host([]);
    await host.plugin(plugin as never, { watch: false, settings: { stateDir: join(dir, "state"), defaultImage: IMAGE } });
    expect(host.tools().map((tool) => tool.name).sort()).toEqual(["q_atif", "q_author", "q_blind", "q_brief", "q_compute", "q_decide", "q_experience", "q_image", "q_intake", "q_publish", "q_reconstruct", "q_research", "q_solve"]);
    expect(host.instructions()).toContain("科学题目生产流程");
    expect(host.instructions()).toContain(join(guidanceRoot(), "contracts", "live-inquiry.md"));
    expect(host.roles().map((role) => role.name)).toEqual(["answerer"]);
    const task = taskWithPackage(dir);
    const tools = new Map(host.tools().map((tool: ToolDefinition) => [tool.name, tool]));
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args as never, { signal: new AbortController().signal, sessionId: "s1" }) as Promise<unknown> | unknown;
    // A stage refusal comes back as the stage's own ready=false reason.
    expect(() => call("q_blind", { action: "prepare", task_dir: join(dir, "missing") })).toThrow(/"ready":false/);
    const decision = call("q_decide", { task_dir: task, question: "Which type?", options: [{ id: "a", label: "optimization", consequence: "x" }, { id: "b", label: "selection", consequence: "y" }], recommendation: "a", reason: "fits" });
    expect(decision).toMatchObject({ decision_id: "d1" });
    expect(JSON.parse(readFileSync(join(task, "task.json"), "utf8")).state).toBe("waiting-decision");
  });

  it("runs calibration and blind rounds through solver and verifier jobs to a verdict and one notice", async () => {
    const dir = temp("q-chain-");
    const task = taskWithPackage(dir, 2);
    const cfg = config(dir, fakeMolq(dir, "0.4"));
    const host = new Host([new CodexHarness(), new ClaudeCodeHarness()]);
    await host.plugin(plugin as never, { watch: false, settings: { ...cfg, solver: { ...cfg.solver } } });
    const tools = new Map(host.tools().map((tool: ToolDefinition) => [tool.name, tool]));
    const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args as never, { signal: new AbortController().signal, sessionId: "s1" })) as Record<string, unknown>;
    freezePackage(task, 1);
    await expect(call("q_solve", { task_dir: task, action: "ready" })).rejects.toThrow(/flow task/);
    const started = await call("q_solve", { task_dir: task, action: "run", mode: "blind" });
    expect((started.rounds as unknown[]).length).toBe(2);
    await expect(call("q_solve", { task_dir: task, action: "run", mode: "blind" })).rejects.toThrow(/in progress/);
    const notices: string[] = [];
    for (let pass = 0; pass < 4 && notices.length === 0; pass++) {
      await watchOnce(cfg, (session, text) => {
        expect(session).toBe("s1");
        notices.push(text);
        return true;
      });
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Routing: blind_resisted");
    const round = JSON.parse(readFileSync(join(task, "blind", "v1", "blind", "round-01", "round.json"), "utf8"));
    expect(round).toMatchObject({ status: "scored", reward: 0.4, termination: "finished", harness: "codex", model: "model-x" });
    expect(existsSync(join(task, "blind", "v1", "blind", "round-01", "artifacts", "outputs", "answer.txt"))).toBe(true);
    expect(existsSync(join(task, "blind", "v1", "blind", "round-01", "verification", "verifier", "reward.txt"))).toBe(true);
    // A second pass sends nothing new.
    await watchOnce(cfg, () => {
      throw new Error("no further notice expected");
    });
  });
});
