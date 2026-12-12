/**
 * Infrastructure end-to-end check of `@tack/taskforge` on the configured
 * cluster, without a model: a tiny Harbor package is published into a flow
 * task (as Stage03 leaves it), calibrated with its reference solution (solver
 * job → verifier job → verdict → notice), and one taskforge_compute job runs.
 * Optionally (`--blind`) the Stage04 service is readied and one blind round
 * runs the configured solver CLI.
 *
 *   node scripts/taskforge-e2e.ts [--blind] [--dir DIR]
 *
 * Uses ~/.tack/taskforge.json. Prints each step; exits non-zero on failure.
 */
import { mkdirSync, mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Host, type ToolDefinition } from "@tack/harness";
import * as plugin from "@tack/taskforge";
import { loadConfig, roundPackage, stagePackageDigest, watchOnce } from "@tack/taskforge";

const args = process.argv.slice(2);
const blind = args.includes("--blind");
const dirArg = args.indexOf("--dir");
const root = dirArg >= 0 ? args[dirArg + 1]! : mkdtempSync(join(tmpdir(), "taskforge-e2e-"));
const config = loadConfig();

const host = new Host();
await host.plugin(plugin as never, { watch: false });
const tools = new Map(host.tools().map((tool: ToolDefinition) => [tool.name, tool]));
const call = async (name: string, input: Record<string, unknown>) => {
  const value = await tools.get(name)!.execute(input as never, { signal: new AbortController().signal, sessionId: "e2e-session" });
  console.log(`${name} ${String(input.action ?? "")}:`, JSON.stringify(value).slice(0, 600));
  return value as Record<string, unknown>;
};

const task = join(root, "task");
const pkg = join(task, "artifacts", "q1", "v1", "problems");
for (const sub of ["environment", "tests", "solution"]) mkdirSync(join(pkg, sub), { recursive: true });
mkdirSync(join(task, "inputs"), { recursive: true });
mkdirSync(join(task, "skillbank"), { recursive: true });
writeFileSync(join(task, "skillbank", "SKILL.md"), "# e2e\n");
writeFileSync(join(task, "inputs", "question-config.json"), JSON.stringify({ schema_version: 1, task_id: "e2e", question_id: "q1", execution: { mode: "author-and-validate", question_type: "optimization", profile: "default" }, validation: { workflow: "research-loop-v2", analysis_threshold: 0.6, hint_enabled: false, max_blind_rounds: 1 }, researcher: {} }));
writeFileSync(join(pkg, "instruction.md"), "Compute the sum of the integers from 1 to N, where N is given in inputs/n.txt. Write the number to /app/outputs/answer.txt.\n");
mkdirSync(join(pkg, "environment", "inputs"), { recursive: true });
writeFileSync(join(pkg, "environment", "inputs", "n.txt"), "100\n");
writeFileSync(join(pkg, "environment", "resource.json"), JSON.stringify({ schema_version: 1, resources: [] }));
writeFileSync(join(pkg, "tests", "test.sh"), `#!/bin/sh
mkdir -p /logs/verifier
n=$(cat /app/inputs/n.txt)
want=$((n*(n+1)/2))
got=$(cat /app/outputs/answer.txt 2>/dev/null | tr -d '[:space:]')
if [ "$got" = "$want" ]; then echo 1 > /logs/verifier/reward.txt; else echo 0 > /logs/verifier/reward.txt; fi
`);
writeFileSync(join(pkg, "solution", "solve.sh"), "#!/bin/sh\nn=$(cat /app/inputs/n.txt)\nmkdir -p /app/outputs\necho $((n*(n+1)/2)) > /app/outputs/answer.txt\n");
chmodSync(join(pkg, "tests", "test.sh"), 0o755);
chmodSync(join(pkg, "solution", "solve.sh"), 0o755);
writeFileSync(join(pkg, "task.toml"), `schema_version = "1.3"
artifacts = [{source = "/app/outputs", destination = "outputs"}]

[task]
name = "e2e/sum"

[environment]
workdir = "/app"
docker_image = "${config.defaultImage}"
cpus = 2
memory_mb = 2048
storage_mb = 4096

[agent]
timeout_sec = 1200

[verifier]
environment_mode = "separate"
timeout_sec = 300
`);
writeFileSync(join(task, "inputs", "input-manifest.json"), JSON.stringify({ schema_version: 1, status: "ready", task_id: "e2e", question_id: "q1", current_package: { root: "artifacts/q1/v1/problems", sha256: stagePackageDigest(pkg) } }));
const version = roundPackage(task).frozen.version;
await call("taskforge_solve", { task_dir: task, action: "run", mode: "oracle", version });
mkdirSync(join(task, "work", "hello"), { recursive: true });
writeFileSync(join(task, "work", "hello", "run.sh"), "python3 -c 'import platform;print(platform.python_version())' > out.txt; nproc >> out.txt\n");
await call("taskforge_compute", { task_dir: task, action: "submit", workdir: "work/hello", command: "bash run.sh", time_limit_seconds: 1800, cpus: 2, memory_gib: 4, results_dir: "work/hello-results" });
if (blind) {
  await call("taskforge_solve", { task_dir: task, action: "ready" });
  await call("taskforge_solve", { task_dir: task, action: "run", mode: "blind", count: 1, version });
}

const notices: string[] = [];
const deadline = Date.now() + 90 * 60_000;
for (;;) {
  const pass = await watchOnce(config, (_session, text) => {
    notices.push(text);
    console.log(`\n--- notice ---\n${text}\n`);
    return true;
  });
  if (pass.errors.length > 0) console.log("watcher errors:", pass.errors);
  const expected = 2 + (blind ? 1 : 0);
  if (notices.length >= expected) break;
  if (Date.now() > deadline) {
    console.log("timed out waiting for jobs");
    process.exit(1);
  }
  await new Promise((resolve) => setTimeout(resolve, 30_000));
}
const oracle = JSON.parse(readFileSync(join(task, "artifacts", "q1", `v${version}`, "trace", "validation", "service", "oracle", "round-01", "round.json"), "utf8")) as { status: string; reward?: number };
console.log(`oracle round: ${oracle.status} reward=${oracle.reward}`);
console.log(`compute results: ${existsSync(join(task, "work", "hello-results", "out.txt")) ? readFileSync(join(task, "work", "hello-results", "out.txt"), "utf8").trim().replace(/\n/g, " | ") : "missing"}`);
console.log(`task: ${task}`);
process.exit(oracle.status === "scored" && oracle.reward === 1 ? 0 : 1);
