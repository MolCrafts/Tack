/**
 * `@tack/taskforge` without a cluster or a model: job specs (what a solver can
 * and cannot see; nothing of Tack in a job), the reward / platform-failure /
 * routing rules, the batch runner's Stage01 start, launch prompt and finish
 * signal, and the whole solver → verifier → verdict → notice chain against a
 * scripted molq CLI, all on flow tasks.
 */
import { describe, expect, it, rs } from "@rstest/core";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { ClaudeCodeHarness, CodexHarness, Host, type ToolDefinition } from "../../packages/harness/src/index.js";
import * as plugin from "../../packages/taskforge/src/index.js";
import { parseConfig } from "../../packages/taskforge/src/shared/config.js";
import { roundResult, roundsRoot, solverSpec, verifierSpec } from "../../packages/taskforge/src/solve/index.js";
import { batchVerdict, platformFailure, readReward } from "../../packages/taskforge/src/grade/index.js";
import { authorPrepare, authorFinalize } from "../../packages/taskforge/src/flow/author.js";
import { stagePackageDigest } from "../../packages/taskforge/src/flow/digest.js";
import { itemRequest, itemTask, itemTaskId, launchMessage, type BatchItem } from "../../packages/taskforge/src/batch/runner.js";
import { endAttempt, itemRun, itemWorkDir, startAttempt, syncItem } from "../../packages/taskforge/src/batch/lab.js";
import { briefPrepare, briefFinalize } from "../../packages/taskforge/src/flow/brief.js";
import { researchAction } from "../../packages/taskforge/src/flow/research.js";
import { checkCitations, checkedSources, indexSources, verifiedBriefCitations } from "../../packages/taskforge/src/flow/sources.js";
import { intakePrepare, intakeFinalize } from "../../packages/taskforge/src/flow/intake.js";
import { stage04Results } from "../../packages/taskforge/src/solve/service.js";
import { addNotice } from "../../packages/taskforge/src/shared/jobs.js";
import { passed } from "../../packages/taskforge/src/flow/validation.js";
import { writeJson, readJson, sha256File } from "../../packages/taskforge/src/shared/task.js";
import { freezePrepare, publishFreeze } from "../../packages/taskforge/src/flow/publish.js";
import { watchOnce } from "../../packages/taskforge/src/watch.js";
import { useCompute } from "../../packages/taskforge/src/shared/molq.js";
import { ComputeService, loadConfig as computeConfig, MemoryTable, Molq, type ComputeJob } from "../../packages/compute/src/index.js";
import { finalDelivery, imageBuildNote, openDecisions, taskStatus } from "../../packages/taskforge/src/author/tools.js";
import { guidanceRoot } from "../../packages/taskforge/src/shared/guidance.js";
import { accountKey, resolveAccount } from "../../packages/taskforge/src/shared/accounts.js";
import { IMAGE, config, fakeMolq, headless, published, taskWithPackage, temp } from "../taskforge-fixtures.js";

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
      const first = solverSpec(explicit, task, published(task), "blind", headless, { harness: "codex", model: "model-x" });
      expect(first.account).toBe("a");
      expect((first.spec.execution as { env: Record<string, string> }).env.MODEL_API_KEY).toBe("tok-a");
      expect(JSON.stringify(first.summary)).not.toContain("tok-a");
      // The operator switches the config to a wagent account: the next round uses it.
      const switched = parseConfig({ ...base, solver: { ...base.solver, account: { wagent: "codex-b" } } });
      const second = solverSpec(switched, task, published(task), "blind", headless, { harness: "codex", model: "model-x" });
      expect(second.account).toBe("wagent:codex-b");
      expect((second.spec.execution as { env: Record<string, string> }).env.MODEL_API_KEY).toBe("tok-b");
      expect(resolveAccount({ wagent: "codex-b" }, "codex")).toMatchObject({ baseUrl: "http://b.example/v1", gateway: true });
      expect(resolveAccount({ wagent: "codex-main" }, "codex")).toBeUndefined();
      expect(() => resolveAccount({ wagent: "codex-b" }, "claude-code")).toThrow(/not for claude-code/);
      expect(accountKey({ wagent: "codex-b" })).not.toBe(accountKey({ wagent: "codex-main" }));
    } finally {
      delete process.env.WAGENT_STATE_DIR;
    }
  });
});

describe("job specs", () => {
  it("archives transcripts and submissions without Codex process-local arg0 links", () => {
    const dir = temp("q-log-staging-");
    const task = taskWithPackage(dir);
    const cfg = config(dir, "molq");
    const plan = solverSpec(cfg, task, published(task), "blind", headless, { harness: "codex", model: "model-x" });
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

  it("a blind solver sees the statement and environment only, runs the official CLI with its configured companion, and carries nothing of Tack", () => {
    const dir = temp("q-spec-");
    const task = taskWithPackage(dir);
    const frozen = published(task);
    const cfg = config(dir, "molq");
    const companion = join(dir, "codex-code-mode-host");
    writeFileSync(companion, "official-companion-fixture");
    cfg.solver.cliBinaries["codex-code-mode-host"] = companion;
    const plan = solverSpec(cfg, task, frozen, "blind", headless, { harness: "codex", model: "model-x" });
    const { container, env } = plan.spec.execution as { container: { image: string; mounts: { source: string; target: string }[] }; env: Record<string, string> };
    expect(container.image).toBe(IMAGE);
    const targets = container.mounts.map((mount) => mount.target);
    expect(targets).toEqual(["/q-task/environment", "/q-task/instruction.md", "/q-agent/bin/codex", "/q-agent/bin/codex-code-mode-host"]);
    expect(container.mounts).toContainEqual({ source: companion, target: "/q-agent/bin/codex-code-mode-host" });
    expect(container.mounts.some((mount) => mount.source.includes("/tests") || mount.source.includes("/solution"))).toBe(false);
    expect(env.MODEL_KEY).toBe("sk-test-secret");
    expect(env.HTTPS_PROXY).toBe("http://proxy.example:1");
    const script = (plan.spec.execution as { units: { command: { argv: string[] } }[] }).units[0]!.command.argv[2]!;
    expect(script).toContain("/q-agent/bin/codex exec");
    expect(script).toContain("timeout -k 30 600");
    expect(script).toContain("no blind round can run on it"); // where the machine mounts the answers
    expect(JSON.stringify(plan.spec).toLowerCase()).not.toMatch(/tack/);
    expect(JSON.stringify(plan.summary)).not.toContain("sk-test-secret");
    const oracle = solverSpec(cfg, task, frozen, "oracle", headless, { harness: "codex", model: "model-x" });
    expect(JSON.stringify(oracle.spec)).toContain("/q-task/solution");
    expect(JSON.stringify(oracle.spec)).not.toContain("sk-test-secret");
    const verifier = verifierSpec(cfg, task, frozen, join(roundsRoot(task, 1, "blind"), "round-01"));
    const verified = verifier.spec.execution as { container: { mounts: { target: string }[] }; env: Record<string, string> };
    expect(verified.container.mounts.map((mount) => mount.target)).toEqual(["/q-task/environment", "/tests", "/q-submission"]);
    expect(verified.env.MODEL_KEY).toBeUndefined();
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
    const json = join(dir, "v", "reward.json");
    writeJson(json, { elapsed_sec: 1 });
    expect(readReward(join(dir, "v")).reason).toMatch(/finite/);
    writeJson(json, { score: 1, reward: 0 });
    expect(readReward(join(dir, "v")).reason).toMatch(/conflicting/);
    writeJson(json, { score: 0 });
    expect(readReward(join(dir, "v"))).toEqual({ reward: 0 });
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
      const roundDir = join(roundsRoot(task, 1, "blind"), `round-0${round}`);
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
    expect(host.tools().map((tool) => tool.name).sort()).toEqual(["taskforge_atif", "taskforge_author", "taskforge_blind", "taskforge_brief", "taskforge_compute", "taskforge_decide", "taskforge_experience", "taskforge_image", "taskforge_intake", "taskforge_publish", "taskforge_reconstruct", "taskforge_research", "taskforge_solve"]);
    expect(host.instructions()).toContain("科学题目生产流程");
    expect(host.instructions()).toContain(join(guidanceRoot(), "contracts", "live-inquiry.md"));
    expect(host.roles().map((role) => role.name)).toEqual(["answerer"]);
    const task = taskWithPackage(dir);
    const tools = new Map(host.tools().map((tool: ToolDefinition) => [tool.name, tool]));
    const call = (name: string, args: Record<string, unknown>) => tools.get(name)!.execute(args as never, { signal: new AbortController().signal, sessionId: "s1" }) as Promise<unknown> | unknown;
    // A stage refusal comes back as the stage's own ready=false reason.
    expect(() => call("taskforge_blind", { action: "prepare", task_dir: join(dir, "missing") })).toThrow(/"ready":false/);
    const decision = call("taskforge_decide", { task_dir: task, question: "Which type?", options: [{ id: "a", label: "optimization", consequence: "x" }, { id: "b", label: "selection", consequence: "y" }], recommendation: "a", reason: "fits" });
    expect(decision).toMatchObject({ decision_id: "d1" });
    expect(openDecisions(task).map((item) => item.id)).toEqual(["d1"]);
  });

  it("runs calibration and blind rounds through solver and verifier jobs to a verdict and one notice", async () => {
    const dir = temp("q-chain-");
    const task = taskWithPackage(dir, 2);
    const cfg = config(dir, "unused");
    // Every job goes through the compute service (as in tack web), here over a scripted molq.
    const computeSettings = computeConfig({ molq: fakeMolq(dir, "0.4") }, { TACK_HOME: join(dir, "home") });
    const table = new MemoryTable<ComputeJob>();
    const compute = new ComputeService({ config: () => computeSettings, molq: new Molq(() => computeSettings), table, logger: { warn: () => {} } });
    const release = useCompute(compute, async (owner) => (owner.task === task ? "dsh-session-1" : undefined));
    const host = new Host([new CodexHarness(), new ClaudeCodeHarness()]);
    await host.plugin(plugin as never, { watch: false, settings: { ...cfg, solver: { ...cfg.solver } } });
    const tools = new Map(host.tools().map((tool: ToolDefinition) => [tool.name, tool]));
    const call = async (name: string, args: Record<string, unknown>) => (await tools.get(name)!.execute(args as never, { signal: new AbortController().signal, sessionId: "s1" })) as Record<string, unknown>;
    await expect(call("taskforge_solve", { task_dir: task, action: "run", mode: "blind" })).rejects.toThrow(/ready the service/);
    expect(await call("taskforge_solve", { task_dir: task, action: "ready" })).toMatchObject({ ready: true });
    const started = await call("taskforge_solve", { task_dir: task, action: "run", mode: "blind" });
    expect((started.rounds as unknown[]).length).toBe(2);
    await expect(call("taskforge_solve", { task_dir: task, action: "run", mode: "blind" })).rejects.toThrow(/in progress/);
    const notices: string[] = [];
    for (let pass = 0; pass < 4 && notices.length === 0; pass++) {
      await compute.poll();
      // Two watchers at once (two batches in one process): the work and the notice still happen once.
      const notify = (session: string, text: string) => {
        expect(session).toBe("s1");
        notices.push(text);
        return true;
      };
      await Promise.all([watchOnce(cfg, notify, headless), watchOnce(cfg, notify, headless)]);
    }
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Routing: blind_resisted");
    const roundDir = join(roundsRoot(task, 1, "blind"), "round-01");
    const round = JSON.parse(readFileSync(join(roundDir, "round.json"), "utf8"));
    expect(round).toMatchObject({ status: "scored", reward: 0.4, termination: "finished", harness: "codex", model: "model-x" });
    expect(existsSync(join(roundDir, "artifacts", "outputs", "answer.txt"))).toBe(true);
    expect(existsSync(join(roundDir, "verification", round.verifier_run, "verifier", "reward.txt"))).toBe(true);
    // The service wrote each scored round's Stage04 result for taskforge_blind record.
    expect(JSON.parse(readFileSync(join(roundDir, "stage04-result.json"), "utf8"))).toMatchObject({ round: 1, status: "completed", score: 0.4 });
    expect(taskStatus(cfg, task)).toMatchObject({ question_id: "q1", stage01: "ready", current_package: { revision: "artifacts/q1/v1", max_blind_rounds: 2 }, delivery: null });
    // A second pass sends nothing new.
    await watchOnce(cfg, () => {
      throw new Error("no further notice expected");
    }, headless);
    // The compute ledger holds every job, in the item's session, submitted by taskforge.
    const jobs = compute.list();
    expect(jobs.length).toBe(4);
    expect(jobs.every((job) => job.plugin === "taskforge" && job.sessionId === "dsh-session-1" && job.state === "completed" && job.cluster === "test-cluster")).toBe(true);
    // What is finished is read once per process, not at every pass.
    const finished = readdirSync(join(cfg.stateDir, "jobs"));
    for (const name of finished) writeFileSync(join(cfg.stateDir, "jobs", name), "no longer JSON");
    for (const name of readdirSync(join(cfg.stateDir, "notices"))) writeFileSync(join(cfg.stateDir, "notices", name), "no longer JSON");
    expect(await watchOnce(cfg, () => true, headless)).toEqual({ refreshed: 0, settled: 0, delivered: 0, errors: [] });
    release();
  });

  it("asks for a refused verifier again", async () => {
    const dir = temp("q-held-");
    const task = taskWithPackage(dir, 2);
    const cfg = config(dir, "unused");
    const settings = computeConfig({ molq: fakeMolq(dir, "0.4") }, { TACK_HOME: join(dir, "home") });
    const molq = new Molq(() => settings);
    let refuse = 1;
    const submit = molq.submit.bind(molq);
    molq.submit = async (cluster, root, spec, key) => {
      if (String((spec.scheduling as { name: string }).name).startsWith("q-verify") && refuse-- > 0) return { ok: false, error: { kind: "UNAVAILABLE", message: "try later" } };
      return submit(cluster, root, spec, key);
    };
    const compute = new ComputeService({ config: () => settings, molq, table: new MemoryTable<ComputeJob>(), logger: { warn: () => {} } });
    const release = useCompute(compute, async () => "dsh-session-1");
    const host = new Host([new CodexHarness(), new ClaudeCodeHarness()]);
    await host.plugin(plugin as never, { watch: false, settings: { ...cfg, solver: { ...cfg.solver } } });
    const solve = host.tools().find((tool: ToolDefinition) => tool.name === "taskforge_solve")!;
    const call = async (args: Record<string, unknown>) => (await solve.execute({ task_dir: task, ...args } as never, { signal: new AbortController().signal, sessionId: "s1" })) as Record<string, unknown>;
    await call({ action: "ready" });
    expect(((await call({ action: "run", mode: "blind" })).rounds as unknown[]).length).toBe(2);
    const notices: string[] = [];
    const errors: string[] = [];
    for (let pass = 0; pass < 100 && notices.length === 0; pass++) {
      await compute.poll();
      await new Promise((resolve) => setTimeout(resolve, 50)); // a freed place is given away on its own time
      errors.push(...(await watchOnce(cfg, (_session, text) => notices.push(text) > 0, headless)).errors);
    }
    expect(errors).toEqual([expect.stringContaining("try later")]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain("Routing: blind_resisted");
    const second = join(roundsRoot(task, 1, "blind"), "round-02");
    expect(readFileSync(join(second, "verification", roundResult(second)!.verifier_run!, "verifier", "reward.txt"), "utf8")).toBe("0.4");
    release();
  });

  it("stops its watcher when the plugin is unloaded", async () => {
    const dir = temp("q-watch-");
    const cfg = config(dir, "unused");
    addNotice(cfg, "s1", join(dir, "task"), "a job ended");
    const host = new Host([]);
    let asked = 0;
    host.notify = () => {
      asked++;
      return false; // not open here: it is offered again at the next pass
    };
    const fiber = await host.ctx.plugin(plugin as never, { settings: { ...cfg, solver: { ...cfg.solver } } } as never);
    const passed = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    await passed(1300);
    expect(asked).toBe(1);
    // A watcher left behind has lost its services: every later pass would fail, and say so.
    const errors = rs.spyOn(console, "error").mockImplementation(() => {});
    await (fiber as unknown as { dispose(): Promise<void> }).dispose();
    await passed(1300);
    expect(asked).toBe(1);
    expect(errors.mock.calls).toEqual([]);
    errors.mockRestore();
  });
});

describe("batch runner", () => {
  it("starts Stage01 in the item's work directory, prompts with the task's own configuration, and finishes on Stage08's record", async () => {
    const dir = temp("q-batch-");
    writeFileSync(join(dir, "paper.txt"), "sum of 1..100 is 5050\n");
    writeFileSync(join(dir, "SKILL.md"), "# skill\n");
    const item: BatchItem = {
      id: "lj-1",
      goal: "A question about Lennard-Jones clusters.",
      request: { schema_version: 1, materials: [join(dir, "paper.txt")], execution: { mode: "author-and-validate", question_type: "optimization" }, validation: { max_blind_rounds: 2, analysis_threshold: 0.5 }, skillbank: [join(dir, "SKILL.md")] },
    };
    const run = itemRun(join(dir, "ws"), "lj", item.id);
    expect(run.dir).toBe(join(dir, "ws", "projects", "taskforge", "experiments", "lj", "runs", "item=lj-1"));
    const work = itemWorkDir(run, item.id);
    expect(work).toBe(join(dir, "ws", "projects", "taskforge", "work", "lj", "lj-1"));
    const task = itemTask("lj", item, work);
    expect(task).toBe(join(work, itemTaskId("lj", "lj-1")));
    expect(itemTaskId("lj", "lj-1")).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    expect(itemTaskId("other", "lj-1")).not.toBe(itemTaskId("lj", "lj-1"));
    const prepared = await intakePrepare(itemRequest("lj", item, work));
    expect(prepared.task_dir).toBe(task);
    const text = launchMessage(item, task, join(dir, "out"), config(dir, "molq"));
    expect(text).toContain(`任务目录：${task}`);
    expect(text).toContain(`${task}/inputs/materials/001-paper.txt`);
    expect(text).toContain("题目类型：optimization");
    expect(text).toContain("执行范围：出题并验证");
    expect(text).toContain(`交付目录：${join(dir, "out")}`);
    expect(text).toContain("最大盲解轮数：2");
    expect(text).toContain("A question about Lennard-Jones clusters.");
    expect(finalDelivery(task)).toBeUndefined();

    // The attempt's journal follows the flow's files.
    const execution = startAttempt(run, { harness: "codex", harness_session_id: "t-1" });
    syncItem(run, execution, task);
    const status = (): Record<string, unknown> => Object.fromEntries(execution.journal().task_configs.map((entry) => [entry.task_id, entry.status]));
    expect(status()).toMatchObject({ "stage01-intake": "running", "stage02-brief": "pending", "stage08-publish": "pending" });
    writeFileSync(join(task, "inputs", "input-manifest.json"), JSON.stringify({ status: "ready" }));
    mkdirSync(join(task, "inputs", "brief"), { recursive: true });
    writeFileSync(join(task, "inputs", "brief", "QuestionDesignBrief.json"), "{}");
    writeFileSync(join(task, "inputs", "brief", "QuestionDesignBrief.md"), "# 简报\n");
    const qid = String(prepared.question_id);
    mkdirSync(join(task, "artifacts", qid, "v1", "problems"), { recursive: true });
    writeFileSync(join(task, "artifacts", qid, "v1", "problems", "task.toml"), "x = 1\n");
    syncItem(run, execution, task);
    expect(status()).toMatchObject({ "stage01-intake": "completed", "stage02-brief": "completed", "stage03-author": "completed", "stage08-publish": "running" });
    expect(readFileSync(join(run.dir, "knowledges", "design-brief.md"), "utf8")).toContain("class: Note");
    expect(existsSync(join(run.experiment.dir, "assets", "item-lj-1--package-v1", "asset.json"))).toBe(true);

    writeFileSync(join(task, "inputs", "input-manifest.json"), JSON.stringify({ status: "ready", final_freeze: { signal: "frozen", delivery_path: join(dir, "out") } }));
    expect(finalDelivery(task)).toMatchObject({ signal: "frozen", record: { delivery_path: join(dir, "out") } });
    syncItem(run, execution, task);
    expect(status()["stage08-publish"]).toBe("completed");
    expect(readFileSync(join(run.dir, "knowledges", "delivery.md"), "utf8")).toContain("class: Report");
    endAttempt(execution, "succeeded");
    expect(execution.record()).toMatchObject({ status: "succeeded", executor: { plugin: "@tack/taskforge", harness_session_id: "t-1" } });

    // A restarted runner seals a leftover open attempt and resumes from it.
    const leftover = startAttempt(run, {});
    const next = startAttempt(run, {});
    expect(leftover.record()).toMatchObject({ status: "interrupted" });
    expect(next.record()).toMatchObject({ id: "e03", mode: "resume", based_on_execution_id: "e02" });
  });
});

describe("source citations", () => {
  const cases = JSON.parse(readFileSync(new URL("../fixtures/citations-v1.json", import.meta.url), "utf8")) as {
    material: string; valid: unknown[]; invalid: unknown[][]; expected: unknown; pdf: unknown[];
  };

  it("checks exact portable quotes and binds the reviewed brief to the frozen sources", async () => {
    const dir = temp("q-cite-");
    const materials = join(dir,"research");
    mkdirSync(materials);
    writeFileSync(join(materials,"paper.md"), cases.material);
    writeFileSync(join(materials,"supplement.csv"), "4,5");
    const { task_dir: task } = await intakePrepare({ schema_version: 1, artifact_root:join(dir,"work"), materials:[materials],
      execution:{mode:"author-only",question_type:"optimization"},
      skillbank:[join(process.cwd(),"packages/taskforge/guidance/flow/skillbank/optimization-teacher/v9")] });
    intakeFinalize(task,{schema_version:1,ready:true,checked_by:"test",checked_at:"2026-03-22T01:02:03Z"});
    const prepared = briefPrepare(task);
    expect(readJson(String(prepared.context))).toMatchObject({citation_sources:[{
      text:"source-1.md",stored:"001-research/paper.md",path:"inputs/source-text/source-1.md",
    }]});
    const config = readJson<Record<string,unknown>>(join(task,"inputs/question-config.json"))!;
    const sources = checkedSources(task,config);
    for (const refs of cases.invalid) expect(() => checkCitations(task,sources,refs)).toThrow();
    expect(checkCitations(task, sources, cases.valid)).toEqual(cases.expected);

    // Replay a fixture host response through the normal research journal and handoff.
    const reviewFixture = (stage: string, deliverables: string[]) => {
      const { question_id } = researchAction(task,"ask",{stage,question:"How many rows?",reason:"size"});
      const args = {stage,question_id};
      const { evidence_id } = researchAction(task,"investigate",{...args,path:"inputs/source-text/source-1.md"});
      const { dispatch } = researchAction(task,"dispatch",args) as { dispatch:Record<string,unknown> };
      const host = { dispatch_id:dispatch.id, agent_id:"fixture", host_reference:"fixture:1" };
      researchAction(task,"bind",{...args,binding:{...host,tool:dispatch.requested_tool,arguments:dispatch.requested_arguments}});
      researchAction(task,"complete",{...args,evidence_ids:[evidence_id],completion:{
        ...host,completion_source:"collaboration.final_answer",status:"completed",text:"4 rows including zeros.",
      }});
      researchAction(task,"review",{...args,artifacts:deliverables,decision:"sufficient",text:"verified",design_impact:"keep all"});
      researchAction(task,"finish",{stage,deliverables,reason:"verified"});
    };
    const json = join(task,"reviewed.json");
    const md = join(task,"reviewed.md");
    writeJson(json,{question_type:"optimization",evidence:cases.valid});
    writeFileSync(md,"# Four rows\n");
    reviewFixture("brief",[json,md]);
    const before = sha256File(json);
    expect(briefFinalize(task,json,md).citations).toEqual(cases.expected);
    const manifest = readJson<Record<string,unknown>>(join(task,"inputs/input-manifest.json"))!;
    const reviewed = join(task,"inputs/brief/QuestionDesignBrief.json");
    expect(sha256File(reviewed)).toBe(before);
    expect(verifiedBriefCitations(task,manifest,config)).toEqual(cases.expected);
    const extracted = join(task,"inputs/source-text/source-1.md");
    const original = readFileSync(extracted);
    writeFileSync(extracted,"incorrect");
    expect(() => authorPrepare(task)).toThrow(/extracted text changed/);
    writeFileSync(extracted,original);
    expect(authorPrepare(task)).toMatchObject({prepared:true});
    const candidate = join(task, "candidate");
    cpSync(new URL("../fixtures/terminal-v1/", import.meta.url),candidate,{recursive:true});
    reviewFixture("author",[candidate]);
    const record = authorFinalize(task, candidate);
    const delivery = join(dir,"delivery");
    freezePrepare(task,delivery);
    writeJson(join(task, "inputs/publish/editorial-review.json"), {
      decision:"accept", source_package_sha256:record.package_sha256, candidate_package_sha256:stagePackageDigest(candidate),
      equivalence_review:"same", readability_review:"clear",
    });
    expect(publishFreeze(task,candidate,delivery)).toMatchObject({signal:"frozen"});
    expect(readJson(join(delivery,"trace/citations.json"))).toEqual(cases.expected);
    expect(readFileSync(join(delivery,"trace/source-text/source-1.md"))).toEqual(original);
    expect(existsSync(join(delivery,"problem/citations.json"))).toBe(false);
    writeJson(reviewed,{question_type:"optimization",evidence:[]});
    expect(() => authorPrepare(task)).toThrow(/changed after review/);
    writeFileSync(join(task,"inputs/materials/001-research/paper.md"),"rewritten");
    expect(() => checkedSources(task,config)).toThrow(/materials changed/);
  });

  it("keeps legacy and validate-only materials out of the extraction path", async () => {
    const task = temp("q-cite-legacy-");
    expect(checkedSources(task, {})).toEqual([]);
    expect(await indexSources(task,"validate-only")).toBeUndefined();
    expect(existsSync(join(task,"inputs/source-text"))).toBe(false);
  });

  it.skipIf(spawnSync("pdftotext", ["-v"]).status !== 0)("extracts and verifies page two of a PDF", async () => {
    const task = temp("q-cite-pdf-");
    const path = join(task,"inputs/materials/001-paper.PDF");
    mkdirSync(join(task,"inputs/materials"),{recursive:true});
    cpSync(new URL("../fixtures/citations-v1.pdf", import.meta.url),path);
    const config = {citation_index:await indexSources(task,"author-only")};
    const evidence = checkCitations(task,checkedSources(task,config),cases.pdf)!.evidence[0]!;
    expect(evidence).toMatchObject({start_line:3,end_line:3,start_page:2,end_page:2,source_sha256:sha256File(path)});
    const text = readFileSync(join(task,"inputs/source-text/source-1.txt"));
    expect(text.subarray(evidence.byte_start,evidence.byte_end).toString()).toBe(evidence.quote);
    writeFileSync(path,"invalid PDF");
    await expect(indexSources(task,"author-only")).rejects.toThrow(/PDF text extraction failed/);
  });
});
