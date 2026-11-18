/**
 * taskforge as the TaskFoundry host adapter (spec §6.6): each tool runs the
 * exact CLI and returns its receipt or refusal; nothing judges science.
 * TaskFoundry, wisehub and taskfoundry-lavas are stood in by small scripts.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { parseConfig } from "../../packages/taskforge/src/config.js";
import { BlindAlarms } from "../../packages/taskforge/src/alarm.js";
import { Jobs } from "../../packages/taskforge/src/jobs.js";
import { persona, skillBody } from "../../packages/taskforge/src/persona.js";
import { setDockerImage, tfBlind, tfBlindStatus, tfEnv, tfResearch, tfStage } from "../../packages/taskforge/src/tools/tf-tools.js";
import type { TaskforgeDeps } from "../../packages/taskforge/src/tools/types.js";

let work: string;
let deps: TaskforgeDeps;
const exec = () => ({ signal: new AbortController().signal });
const DIGEST = `sha256:${"a".repeat(64)}`;

function script(path: string, body: string): string {
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

beforeAll(() => {
  work = mkdtempSync(join(tmpdir(), "taskforge-tf-"));
  const root = join(work, "TaskFoundry");
  // Stand-in stage modules: echo argv and cwd as JSON; stage03_author refuses like a failed handoff.
  for (const name of ["stage01_intake", "stage03_author", "authoring_loop", "stage04_blind"]) {
    mkdirSync(join(root, name), { recursive: true });
    writeFileSync(join(root, name, "__init__.py"), "");
  }
  writeFileSync(join(root, "stage01_intake", "__main__.py"), "import json, os, sys\nprint(json.dumps({'argv': sys.argv[1:], 'cwd': os.getcwd()}))\n");
  writeFileSync(join(root, "stage03_author", "__main__.py"), "import sys\nprint('package changed after publication', file=sys.stderr)\nsys.exit(2)\n");
  writeFileSync(join(root, "authoring_loop", "__main__.py"), "import json, sys\nprint(json.dumps({'argv': sys.argv[1:]}))\n");
  // Stand-in alarm CLI: `arm` records its trusted thread and returns an alarm dir; `run` queues one message like TaskFoundry's watcher.
  writeFileSync(
    join(root, "stage04_blind", "alarm_cli.py"),
    [
      "import json, os, subprocess, sys",
      "a = sys.argv[1:]",
      "if a[0] == 'arm':",
      "    d = os.path.join(a[a.index('--runtime-dir') + 1], 'alarm')",
      "    os.makedirs(d, exist_ok=True)",
      "    json.dump({'thread': os.environ['CODEX_THREAD_ID'], 'queue': a[a.index('--queue-binary') + 1]}, open(os.path.join(d, 'alarm.json'), 'w'))",
      "    print(json.dumps({'armed': True, 'alarm_dir': d}))",
      "else:",
      "    d = a[a.index('--alarm-dir') + 1]",
      "    rec = json.load(open(os.path.join(d, 'alarm.json')))",
      "    subprocess.run([rec['queue'], 'queue', '--thread', rec['thread'], '--message', 'round 1 finished'], check=True)",
    ].join("\n"),
  );
  const wisehub = script(join(work, "wisehub"), `if [[ "$2" == build && "$*" != *--dry-run* ]]; then echo '{"reference": "harbor.will/p/x@${DIGEST}"}'; else echo '{"ok": true, "args": "'"$*"'"}'; fi`);
  const blind = script(join(work, "taskfoundry-lavas"), 'sleep 0.2; echo "{\\"result\\": \\"/t/round-01/result.json\\", \\"args\\": \\"$*\\"}"');
  const blindConfig = join(work, "blind.json");
  writeFileSync(blindConfig, "{}");
  const config = parseConfig({ stateDir: join(work, "state"), taskfoundry: { root, python: "python3" }, wisehub: { bin: wisehub }, blind: { bin: blind, config: blindConfig } });
  deps = { config, jobs: new Jobs(), alarms: new BlindAlarms(config) };
});

afterAll(() => rmSync(work, { recursive: true, force: true }));

describe("taskforge tools", () => {
  it("runs a TaskFoundry stage from its checkout and returns the receipt", async () => {
    const value = await tfStage(deps).execute({ stage: "stage01_intake", args: ["prepare", "--request", "r.json"] }, exec());
    expect(value.text).toMatch(/^ok \(exit 0\)/u);
    expect((value.meta as { result: { argv: string[]; cwd: string } }).result).toEqual({ argv: ["prepare", "--request", "r.json"], cwd: deps.config.taskfoundry.root });
    await expect(tfStage(deps).execute({ stage: "stage05_hint" }, exec())).rejects.toThrow(/unknown stage/u);
  });

  it("returns TaskFoundry's refusal verbatim", async () => {
    const value = await tfStage(deps).execute({ stage: "stage03_author", args: ["finalize"] }, exec());
    expect(value.text).toMatch(/^refused \(exit 2\)/u);
    expect(value.text).toContain("package changed after publication");
  });

  it("passes live-inquiry operations through authoring_loop", async () => {
    const value = await tfResearch(deps).execute({ task: "/t", op: "ask", payload: { stage: "brief", question: "q", reason: "r" } }, exec());
    expect((value.meta as { result: { argv: string[] } }).result.argv).toEqual(["/t", "research", "ask", JSON.stringify({ stage: "brief", question: "q", reason: "r" })]);
    await expect(tfResearch(deps).execute({ task: "/t", op: "import" }, exec())).rejects.toThrow(/unknown research op/u);
  });

  it("writes only a digest-pinned image into task.toml after a real build", async () => {
    const toml = join(work, "task.toml");
    writeFileSync(toml, 'schema_version = "1.3"\n[task]\nname = "org/q"\n\n[environment]\nworkdir = "/app"\ndocker_image = "old:tag"\n\n[agent]\ntimeout_sec = 3600\n');
    const dry = await tfEnv(deps).execute({ action: "build", lock: join(work, "wisehub.lock.json"), dry_run: true, task_toml: toml }, exec());
    expect(dry.text).toMatch(/^ok/u);
    expect(readFileSync(toml, "utf8")).toContain('docker_image = "old:tag"');
    const real = await tfEnv(deps).execute({ action: "build", lock: join(work, "wisehub.lock.json"), task_toml: toml }, exec());
    expect(real.text).toContain(`docker_image = "harbor.will/p/x@${DIGEST}"`);
    const text = readFileSync(toml, "utf8");
    expect(text).toContain(`[environment]\nworkdir = "/app"\ndocker_image = "harbor.will/p/x@${DIGEST}"\n`);
    expect(() => setDockerImage(toml, "harbor.will/p/x:latest")).toThrow(/digest/u);
  });

  it("runs a blind attempt in the background and reports the service output", async () => {
    const started = await tfBlind(deps).execute({ action: "run", task: "/t", round: 1 }, exec());
    const job = (started.meta as { job: string }).job;
    const status = await tfBlindStatus(deps).execute({ job, wait_seconds: 10 }, exec());
    expect(status.text).toMatch(/^ok/u);
    expect(status.text).toContain("run --task-dir /t");
    expect(status.text).toContain("--round 1");
    await expect(tfBlind(deps).execute({ action: "run", task: "/t" }, exec())).rejects.toThrow(/round/u);
    const dry = await tfBlind(deps).execute({ action: "run", task: "/t", round: 2, dry_run: true }, exec());
    expect(dry.text).toContain("--dry-run");
  });

  it("arms TaskFoundry's alarm when the solver starts and delivers its notification to the starting session", async () => {
    const task = join(work, "task");
    const started = await tfBlind(deps).execute({ action: "run", task, round: 1 }, { ...exec(), sessionId: "session-A" });
    const executionId = (started.meta as { execution_id: string }).execution_id;
    expect(executionId).toMatch(/^\d{8}T\d{6}Z-[0-9a-f]{8}$/u);
    // The service writes started.json when the solver really starts.
    const runtime = join(task, "artifacts", "q", "v1", "trace", "validation", "blind", "round-01", "lavas", executionId, "runtime");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "started.json"), "{}");
    const job = deps.jobs.get((started.meta as { job: string }).job)!;
    await job.done;
    for (let i = 0; i < 100 && job.notes.alarm === undefined; i++) await new Promise((r) => setTimeout(r, 100));
    // The service finished before the 5 s poll: no started.json seen while running → not armed; arm directly instead.
    const armed = await deps.alarms.armWhenStarted(task, 1, executionId, "session-A", () => true, new AbortController().signal);
    expect(armed.armed).toBe(true);
    for (let i = 0; i < 100 && deps.alarms.pending().length === 0; i++) await new Promise((r) => setTimeout(r, 100));
    const pending = deps.alarms.pending();
    expect(pending.map((item) => [item.sessionId, item.message])).toEqual([["session-A", "round 1 finished"]]);
    const woken: [string, string][] = [];
    expect(await deps.alarms.deliver(async (id, text) => void woken.push([id, text]))).toBe(1);
    expect(woken).toEqual([["session-A", "round 1 finished"]]);
    expect(deps.alarms.pending()).toEqual([]);
    expect(readdirSync(join(deps.config.stateDir, "alarm-spool", "delivered"))).toHaveLength(1);
  });

  it("keeps a notification queued when the session cannot be woken, and shows it in tf_blind_status", async () => {
    const bin = deps.alarms.queueBinary();
    const thread = "0b7f6f43-5a39-4c0c-9a51-0d8a7b8e1d11";
    execFileSync(bin, ["queue", "--thread", thread, "--message", "orphan notice"]);
    expect(await deps.alarms.deliver(async () => { throw new Error("no controller"); })).toBe(0);
    const status = await tfBlindStatus(deps).execute({}, exec());
    expect(status.text).toContain("orphan notice");
    expect(deps.alarms.pending()).toEqual([]);
    expect(existsSync(bin)).toBe(true);
  });

  it("points the agent at TaskFoundry and names no storage backend", () => {
    const text = `${persona("/tf")}\n${skillBody("/tf")}`;
    expect(text).toContain("/tf/README.md");
    expect(text).toContain("No program state replaces scientific review");
    expect(text).not.toMatch(/molab/iu);
  });
});
