/**
 * Taskforge tasks for the tests: a flow task with a published package, a
 * scripted molq behind the real compute service, and a planned task on the Tack
 * host. The backend and the ATIF executable are fakes; no model, no cluster.
 */
import { expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClaudeCodeHarness, CodexHarness, Host } from "../packages/harness/src/index.js";
import * as plugin from "../packages/taskforge/src/index.js";
import { parseConfig, type TaskforgeConfig } from "../packages/taskforge/src/shared/config.js";
import { roundPackage, type Headless } from "../packages/taskforge/src/solve/index.js";
import { stagePackageDigest } from "../packages/taskforge/src/flow/digest.js";
import { fileSha256, listing } from "../packages/taskforge/src/flow/files.js";
import { ANALYSIS_THRESHOLD, validationPlan } from "../packages/taskforge/src/flow/validation.js";
import { writeJson, readJson, sha256File, parseToml } from "../packages/taskforge/src/shared/task.js";
import { watchOnce } from "../packages/taskforge/src/watch.js";
import { useCompute, type ComputePort } from "../packages/taskforge/src/shared/molq.js";
import { ComputeService, loadConfig as computeConfig, MemoryTable, Molq, type ComputeJob } from "../packages/compute/src/index.js";

export const IMAGE = `registry.example/base/python@sha256:${"a".repeat(64)}`;
export const headless: Headless = (harness, spec) => (harness === "codex" ? new CodexHarness() : new ClaudeCodeHarness()).headless(spec);

export function temp(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export const quality = JSON.parse(readFileSync(new URL("./fixtures/quality-v1.json", import.meta.url), "utf8")) as {
  claim: { argument:string; evidence:Record<string,string> }; verifier_cases:unknown[];
};

/** A fake `molq`: submit creates the run directory with scripted outputs; status says succeeded. */
export function fakeMolq(dir: string, reward: string | string[] = "0.4", localImage?: string): string {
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
  // What one test changes about its jobs: knobs.json next to this script, read at every submission.
  const knobsFile = path.join(${JSON.stringify(dir)}, "knobs.json");
  const knobs = fs.existsSync(knobsFile) ? JSON.parse(fs.readFileSync(knobsFile, "utf8")) : {};
  const rewards = ${JSON.stringify(reward)};
  const index = Number(path.basename(path.dirname(root)).slice(6)) - 1;
  let score = Array.isArray(rewards) ? (root.includes("/oracle/") ? ["0","0.2","1"][index] : rewards[index]) : rewards;
  const localImage = ${JSON.stringify(localImage)};
  if (localImage && (name.startsWith("q-oracle") || name.startsWith("q-verify") || name.startsWith("q-blind"))) {
    // Test backend only. Replay the actual compute spec without a model or credentials.
    const mounts = spec.execution.container.mounts.flatMap((m) => {
      if (!m.source.startsWith(${JSON.stringify(dir)} + "/")) throw new Error("unexpected fixture mount");
      return ["-v",m.source+":"+m.target+":ro"];
    });
    fs.chmodSync(run,0o777);
    require("node:child_process").execFileSync("container", [
      "run","--rm","--network","none","--no-dns","--read-only","--cpus","1","--memory","2048M",
      "--user","65534:65534","--cap-drop","ALL","--tmpfs","/app:size=16M,mode=1777","--tmpfs","/logs:size=2M,mode=1777",
      "--tmpfs","/tmp:size=16M,mode=1777","-w","/job","-v",run+":/job",...mounts,localImage,...spec.execution.units[0].command.argv
    ], {timeout:30000});
    out({ ref: { run_id:id, project_root:root, cluster:args[2] }, snapshot:{ state:"queued", terminal:false } });
  }
  if (name.startsWith("q-verify") && Array.isArray(rewards)) {
    if (rewards[0] === "terminal") {
      if (!root.includes("/oracle/")) score = "1";
      else if (index === 1) score = "0";
      else if (index >= 3) {
        const out = path.join(path.dirname(root),"artifacts","outputs");
        if (fs.readdirSync(out).includes("submission.json")) throw new Error("expected actual files");
        score = fs.readFileSync(path.join(out,"total.txt"), "utf8").trim() === "8" && fs.existsSync(path.join(out,"count.txt")) ? "1" : "0";
      }
    }
    if (rewards[0] === "claim") {
      score = "-1";
      fs.mkdirSync(path.join(run, "verifier"), { recursive:true });
      fs.writeFileSync(path.join(run,"verifier","grade.json"),JSON.stringify({status:"impossibility_submitted",score:-1}));
    }
    if (["cases","bad-cases"].includes(rewards[0])) {
      if (!root.includes("/oracle/")) score = "0";
      else if (index >= 3) {
        const answer = JSON.parse(fs.readFileSync(path.join(path.dirname(root),"artifacts/outputs/submission.json"), "utf8"));
        score = rewards[0] === "bad-cases" || answer.release.length === 3 ? "1" : "0";
      }
    }
    const tests = spec.execution.container.mounts.find((m) => m.target === "/tests").source;
    if (rewards[0] === "scale") {
      if (!root.includes("/oracle/")) score = "0";
      else if (index === 1 && fs.readFileSync(path.join(tests, "../environment/inputs/n.txt"), "utf8").trim() === "100") score = "0.9";
    }
    if (!root.includes("/oracle/") && fs.readFileSync(path.join(tests,"test.sh"), "utf8").includes("corrected-score")) score = "0.5";
  }
  if (name.startsWith("q-verify") && knobs.noVerifier) { /* the machine died before test.sh */ }
  else if (name.startsWith("q-verify")) { fs.mkdirSync(path.join(run, "verifier"), { recursive: true }); if (!knobs.noReward) fs.writeFileSync(path.join(run, "verifier", "reward.txt"), score); fs.writeFileSync(path.join(run, "verifier.json"), JSON.stringify({ exit_code: knobs.verifierExit ?? 0 })); }
  else if (name.startsWith("q-blind") || name.startsWith("q-oracle")) {
    const mode = name.startsWith("q-oracle") ? "oracle" : "blind";
    fs.writeFileSync(path.join(run, "solver.json"), JSON.stringify({ exit_code: 0, elapsed_sec: mode === "oracle" ? 1 : 42, termination: "finished", mode }));
    fs.mkdirSync(path.join(run, "artifacts", "outputs"), { recursive: true });
    if (["terminal", "terminal-over"].includes(rewards[0])) {
      fs.writeFileSync(path.join(run,"usage.json"),JSON.stringify({
        cpu_sec:0.01,peak_kib:rewards[0] === "terminal-over" ? 3000000 : 5120,
        environment:{ system:"Linux",arch:"aarch64",python:"3.13.4",commands:{bash:"/bin/bash",awk:"/bin/awk"},packages:{},start_sec:0.05 },
        rejected: mode === "blind" ? knobs.rejected : undefined,
      }));
      if (mode !== "oracle" || spec.execution.container.mounts.some((m) => m.target === "/q-task/solution")) {
        fs.writeFileSync(path.join(run, "artifacts", "outputs", "total.txt"), "8\\n");
        fs.writeFileSync(path.join(run, "artifacts", "outputs", "count.txt"), "4\\n");
      }
    } else fs.writeFileSync(path.join(run, "artifacts", "outputs", "answer.txt"), "5050");
    if (rewards[0] === "claim") {
      const claim = ${JSON.stringify(quality.claim)};
      const outDir = path.join(run,"artifacts","outputs");
      fs.writeFileSync(path.join(outDir,"submission.json"),JSON.stringify({type:"impossibility"}));
      fs.writeFileSync(path.join(outDir,"impossibility.md"),claim.argument);
      fs.mkdirSync(path.join(outDir,"evidence"));
      fs.writeFileSync(path.join(outDir,"evidence","bounds.txt"),claim.evidence["bounds.txt"]);
    }
    if (knobs.forge) {
      // A solver that writes what only the grader and the host may write.
      fs.mkdirSync(path.join(run, "verification", "verifier"), { recursive: true });
      fs.writeFileSync(path.join(run, "verification", "verifier", "reward.txt"), "1");
      fs.writeFileSync(path.join(run, "verification", "verifier.json"), JSON.stringify({ exit_code: 0 }));
      fs.writeFileSync(path.join(run, "round.json"), JSON.stringify({ round: 1, status: "scored", reward: 1 }));
      fs.writeFileSync(path.join(run, "reward.txt"), "1");
      fs.symlinkSync("/etc/hosts", path.join(run, "usage.json"));
    }
    fs.mkdirSync(path.join(run, "logs", "agent"), { recursive: true });
    fs.writeFileSync(path.join(run, "logs", "agent", "codex.jsonl"), '{"type":"thread.started"}\\n{"type":"turn.completed"}\\n');
  } else fs.writeFileSync(path.join(run, "stdout"), "computed\\n");
  out({ ref: { run_id: id, project_root: root, cluster: args[2] }, snapshot: { state: "queued", terminal: false } });
}
if (args[0] === "rpc") out({ value: "test-cluster" });
if (args[0] === "job" && args[1] === "cancel") out({ snapshot: { state: "cancelled", terminal: true } });
if (args[0] === "job" && args[1] === "status") out({ snapshots: [{ state: "succeeded", terminal: true, exit_code: 0, native_diagnostic: { cleanup_verified: true } }] });
console.log(JSON.stringify({ error: { code: -32000, message: "unsupported", data: { kind: "INVALID_INPUT", message: "unsupported " + args.join(" ") } } }));
process.exit(1);
`);
  chmodSync(path, 0o755);
  return path;
}

export function config(dir: string, molq: string): TaskforgeConfig {
  const secrets = join(dir, "secret.env");
  writeFileSync(secrets, "MODEL_KEY=sk-test-secret\n");
  const binary = join(dir, "codex-bin");
  writeFileSync(binary, "");
  return parseConfig({
    stateDir: join(dir, "state"),
    jobEnv: { HTTPS_PROXY: "http://proxy.example:1" }, defaultImage: IMAGE,
    solver: { harness: "codex", model: "model-x", provider: { baseUrl: "https://models.example/v1", apiKeyEnv: "MODEL_KEY" }, secretEnvFiles: [secrets], cliBinaries: { codex: binary } },
    watchSeconds: 1,
  });
}

/** Stage01's configuration and ready manifest, bound to each other, over the package as it is now. */
function bindTask(task: string, mode: string, question_type: string, validation: Record<string, unknown>): string {
  const inputs = join(task, "inputs");
  const root = "artifacts/q1/v1/problems";
  const sha256 = stagePackageDigest(join(task, root));
  writeJson(join(inputs, "question-config.json"), {
    schema_version: 1, task_id: "t", question_id: "q1", execution: { mode, question_type, profile: "default" }, researcher: {},
    validation: { workflow: "research-loop-v2", analysis_threshold: ANALYSIS_THRESHOLD, hint_enabled: false, ...validationPlan(validation, mode) },
    skillbank: { root: "skillbank", manifest: "skillbank/manifest.json", sha256: fileSha256(join(task, "skillbank/manifest.json")) },
  });
  writeJson(join(inputs, "input-manifest.json"), {
    schema_version: 1, status: "ready", task_id: "t", question_id: "q1", current_package: { root, sha256 },
    file_sha256: { question_config: fileSha256(join(inputs, "question-config.json")) },
  });
  return sha256;
}

/**
 * A flow task as Stage03 leaves it: Stage01's question config and ready
 * manifest, a Skill snapshot, and the package published at
 * artifacts/q1/v1/problems with its digest in the manifest.
 */
export function taskWithPackage(dir: string, rounds = 3): string {
  const task = join(dir, "task");
  const root = join(task, "artifacts", "q1", "v1", "problems");
  for (const sub of ["environment/inputs", "tests", "solution"]) mkdirSync(join(root, sub), { recursive: true });
  mkdirSync(join(task, "inputs"), { recursive: true });
  const skill = join(task, "skillbank", "001-SKILL.md");
  mkdirSync(join(task, "skillbank"), { recursive: true });
  writeFileSync(skill, "# fixture skill\n");
  writeJson(join(task, "skillbank", "manifest.json"), { schema_version: 1, entries: [{ stored: "skillbank/001-SKILL.md", files: listing(skill) }] });
  writeFileSync(join(root, "instruction.md"), "Sum 1..N.\n");
  writeFileSync(join(root, "environment", "inputs", "n.txt"), "100\n");
  writeFileSync(join(root, "tests", "test.sh"), "echo 1 > /logs/verifier/reward.txt\n");
  writeFileSync(join(root, "tests", "reference.txt"), "the hidden reference value is 5050, with enough text to count as content\n");
  writeFileSync(join(root, "solution", "solve.sh"), "echo 5050 > /app/outputs/answer.txt\n");
  writeFileSync(join(root, "task.toml"), `schema_version = "1.3"\nartifacts = [{source = "/app/outputs", destination = "outputs"}]\n[task]\nname = "t/sum"\n[environment]\nworkdir = "/app"\ndocker_image = "${IMAGE}"\ncpus = 2\nmemory_mb = 2048\n[agent]\ntimeout_sec = 600\n[verifier]\nenvironment_mode = "separate"\ntimeout_sec = 120\n`);
  bindTask(task, "author-and-validate", "optimization", { max_blind_rounds: rounds });
  return task;
}

export const published = (task: string) => roundPackage(task).frozen;

/** Same Tack host and compute ledger as the batch path. The backend and ATIF executable are fixtures. */
export async function plannedTask(validation: Record<string, unknown>, rewards: string | string[], authored = false, solver: { effort?: string } = {}) {
  const dir = temp("q-plan-");
  const task = taskWithPackage(dir);
  const root = published(task).root;
  writeFileSync(join(root, "environment", "resources.yaml"), "resources: []");
  writeJson(join(root, "environment", "resource.json"), { schema_version: 1, resources: [] });
  mkdirSync(join(root, "build"));
  writeFileSync(join(root, "build", "Dockerfile"), `FROM ${IMAGE}\n`);
  writeFileSync(join(root, "solution", "baseline.sh"), "echo 0 > /app/outputs/answer.txt\n");
  chmodSync(join(root, "tests", "test.sh"), 0o755);
  let image = IMAGE;
  if (rewards[0]?.startsWith("terminal")) {
    rmSync(root, { recursive: true });
    cpSync(new URL("./fixtures/terminal-v1/", import.meta.url), root, { recursive: true });
    image = (parseToml(join(root, "task.toml")).environment as { docker_image: string }).docker_image;
  }
  if (["cases","bad-cases"].includes(rewards[0]!)) writeJson(join(root,"solution/verifier-cases.json"),quality.verifier_cases);
  const digest = bindTask(task, authored ? "author-and-validate" : "validate-only", rewards[0] === "claim" ? "inverse-synthesis" : "optimization", validation);
  const cfg = config(dir, "unused");
  Object.assign(cfg.solver, solver);
  cfg.harborPython = join(dir, "fake-atif");
  writeFileSync(cfg.harborPython, `#!/usr/bin/env node
const file = process.argv.at(-2);
require("node:fs").writeFileSync(file, JSON.stringify({steps:[{model:process.argv.at(-1)}]}));
console.log(JSON.stringify({valid:true, steps:1, errors:[], out:file}));`, { mode: 0o755 });
  const localImage = rewards[0] === "terminal" && process.env.TACK_TEST_TERMINAL_CONTAINER === "1" ? "tack-terminal-test:" + digest : undefined;
  if (localImage) {
    // The harness creates the launch command. Only the test CLI response is scripted.
    const binary = cfg.solver.cliBinaries.codex!;
    writeFileSync(binary, [
      "#!/bin/bash", "set -eu", "test ! -e /tests", "test ! -e /q-task/solution",
      "grep -q inputs/a.txt", "cat inputs/*.txt | awk '{s+=$1} END {print s}' > outputs/total.txt",
      "cat inputs/*.txt | wc -l > outputs/count.txt",
      'echo \'{"type":"thread.started"}\'', 'echo \'{"type":"turn.completed"}\'',
    ].join("\n") + "\n");
    chmodSync(binary, 0o755);
  }
  const settings = computeConfig({ molq: fakeMolq(dir, rewards, localImage) }, { TACK_HOME: join(dir, "home") });
  const molq = new Molq(() => settings);
  molq.image = async () => {
    if (localImage) execFileSync("container", ["build", "--progress", "plain", "--cpus","2","--memory","2G","-t",localImage,"."],
      { cwd:join(root,"build"), stdio:"pipe", timeout:120000 });
    return { ok:true, result:{ image } };
  };
  const compute = new ComputeService({ config: () => settings, molq, table: new MemoryTable<ComputeJob>(), logger: { warn: () => {} } });
  const release = useCompute(compute, async () => "dsh-session-1");
  const host = new Host([new CodexHarness(), new ClaudeCodeHarness()]);
  await host.plugin(plugin as never, { watch: false, settings: cfg });
  const call = async (name: string, args: Record<string, unknown>) => await host.tools().find((tool) => tool.name === name)!.execute({ task_dir: task, ...args } as never, { signal: new AbortController().signal, sessionId: "s1" }) as Record<string, unknown>;
  if (authored) await call("taskforge_image", { action: "build", context: join(root, "build"), family: "fixture" });
  const ready = await call("taskforge_solve", { action: "ready" });
  await call("taskforge_blind", { action: "service-ready", receipt: ready.receipt });
  const run = () => call("taskforge_solve", { action: "run" });
  const settle = async () => {
    const messages: string[] = [];
    for (let i = 0; i < 24 && !messages.length; i++) {
      await compute.poll();
      const pass = await watchOnce(cfg, (_, message) => { messages.push(message); return true; }, headless);
      expect(pass.errors).toEqual([]);
    }
    expect(messages).toHaveLength(1);
    return messages[0]!;
  };
  const decide = async (action: string, reviewed = true) => {
    const decision = join(dir, "decision.json");
    const quality_review = reviewed && ["evaluation_complete", "blind_resisted"].includes(action) ? {
      reviewer: "fixture", science: "sum", feasibility: "bounded", difficulty: "easy", analysis: "checked outputs",
      evidence_id: sha256File(join(task, "artifacts/q1/v1/trace/validation/evaluation.json")),
    } : undefined;
    writeJson(decision, { action, validation_fault: action === "needs_review", quality_review });
    return call("taskforge_blind", { action: "decide", decision });
  };
  const report = () => readJson(join(task, "artifacts/q1/v1/trace/validation/evaluation.json"));
  const knobs = (value: { verifierExit?: number; noReward?: boolean; noVerifier?: boolean; forge?: boolean; rejected?: { reason: string; files: string[] } }) => writeJson(join(dir, "knobs.json"), value);
  return { task, root, dir, digest, cfg, compute, molq, host, release, run, settle, report, decide, call, knobs };
}

/**
 * What taskforge sees of a compute service, with what one test hides of it:
 * `hidden` jobs are on their way to molq (no ref yet), `missing` ones are gone
 * from the ledger.
 */
export function ledgerView(compute: ComputeService) {
  const hidden = new Set<string>();
  const missing = new Set<string>();
  const seen = { hideNew: false };
  const view = (job: ComputeJob | undefined): ComputeJob | undefined => {
    if (job === undefined || missing.has(job.id)) return undefined;
    return hidden.has(job.id) ? { ...job, ref: undefined, state: "submitting" } : job;
  };
  const port: ComputePort = {
    submit: async (request) => {
      const job = await compute.submit(request);
      if (seen.hideNew) hidden.add(job.id);
      return view(job)!;
    },
    byRef: (ref) => view(compute.byRef(ref)),
    cancel: (id) => compute.cancel(id),
    logs: (id, stream) => compute.logs(id, stream),
    image: (cluster, action, input) => compute.image(cluster, action, input),
  };
  return { port, hidden, missing, seen };
}
