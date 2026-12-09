/**
 * TaskFoundry through DSH tools (spec §6.6). Each tool runs a TaskFoundry,
 * wisehub or taskfoundry-lavas CLI exactly and returns its receipt; none of
 * them judges science. TaskFoundry's own checks stay the authority: a refused
 * handoff is returned verbatim.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { newExecutionId } from "../alarm.js";
import { parseCliJson, type ProcResult, runProc } from "../proc.js";
import { json, type TaskforgeDeps, type ToolSpec, type ToolValue } from "./types.js";

/** TaskFoundry stage modules (Stage05 does not exist in research-loop-v2). */
export const STAGES = ["stage01_intake", "stage02_brief", "stage03_author", "stage04_blind", "stage06_experience", "stage07_reconstruction", "stage08_publish"] as const;
export const RESEARCH_OPS = ["ask", "investigate", "dispatch", "bind", "complete", "review", "finish", "reopen", "status"] as const;

function strings(value: unknown, name: string): string[] {
  if (value === undefined) return [];
  if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) throw new Error(`${name} must be a list of strings`);
  return value;
}

function receipt(argv: readonly string[], result: ProcResult): ToolValue {
  const ok = result.code === 0 && result.spawnError === undefined && !result.timedOut;
  const parsed = parseCliJson(result.stdout);
  const status = result.spawnError !== undefined ? `could not start (${result.spawnError})` : result.timedOut ? "timed out" : `exit ${result.code}`;
  const body = parsed.result !== undefined ? json(parsed.result) : result.stdout.trim().slice(-8000);
  const err = result.stderr.trim().slice(-4000);
  return {
    text: `${ok ? "ok" : "refused"} (${status}): ${argv.join(" ")}\n${body}${err !== "" ? `\n--- stderr ---\n${err}` : ""}`,
    meta: { ok, exit: result.code, ...(parsed.result !== undefined && { result: parsed.result }) },
  };
}

function python(deps: TaskforgeDeps, module: string, args: string[], signal: AbortSignal): Promise<{ argv: string[]; result: ProcResult }> {
  const argv = [deps.config.taskfoundry.python, "-B", "-m", module, ...args];
  return runProc(argv, { cwd: deps.config.taskfoundry.root, signal, timeoutMs: deps.config.timeoutSeconds * 1000 }).then((result) => ({ argv, result }));
}

export function tfStage(deps: TaskforgeDeps): ToolSpec<{ stage: string; args?: string[] }> {
  return {
    name: "tf_stage",
    description:
      "Run one TaskFoundry stage command exactly: `python -m <stage> <args...>` from the pinned TaskFoundry checkout (e.g. stage01_intake prepare --request <json-file>; stage03_author finalize --task-dir T --package-dir P; stage04_blind record --task-dir T --result R). Returns TaskFoundry's receipt or its refusal verbatim. Read the stage's skill/SKILL.md and contract before calling.",
    parameters: {
      stage: { type: "string", required: true, enum: [...STAGES], description: "TaskFoundry stage module." },
      args: { type: "array", items: { type: "string" }, description: "Arguments after the module name, as argv (no shell)." },
    },
    async execute(args, exec) {
      if (!(STAGES as readonly string[]).includes(args.stage)) throw new Error(`unknown stage ${args.stage}`);
      const { argv, result } = await python(deps, args.stage, strings(args.args, "args"), exec.signal);
      return receipt(argv, result);
    },
  };
}

export function tfResearch(deps: TaskforgeDeps): ToolSpec<{ task: string; op: string; payload?: Record<string, unknown> }> {
  return {
    name: "tf_research",
    description:
      "TaskFoundry live inquiry (contracts/live-inquiry.md): `python -m authoring_loop <task> research <op> <json>`. Record only the step happening now: ask a question before investigating, investigate real evidence lines, dispatch/bind/complete the real responder turn, then review and decide followup/next/sufficient; finish binds the actual stage deliverables. Every payload carries `stage` (brief|author|experience|difficulty).",
    parameters: {
      task: { type: "string", required: true, description: "TaskFoundry task directory." },
      op: { type: "string", required: true, enum: [...RESEARCH_OPS], description: "Inquiry operation." },
      payload: { type: "object", additionalProperties: true, description: "The operation's JSON fields (omit for status)." },
    },
    async execute(args, exec) {
      if (!(RESEARCH_OPS as readonly string[]).includes(args.op)) throw new Error(`unknown research op ${args.op}`);
      const rest = args.op === "status" ? [] : [JSON.stringify(args.payload ?? {})];
      const { argv, result } = await python(deps, "authoring_loop", [resolve(args.task), "research", args.op, ...rest], exec.signal);
      return receipt(argv.slice(0, -rest.length || undefined), result);
    },
  };
}

/** Set `[environment].docker_image` in a candidate package's task.toml (only a digest-pinned reference). */
export function setDockerImage(taskToml: string, reference: string): void {
  if (!/@sha256:[0-9a-f]{64}$/u.test(reference)) throw new Error(`refusing a reference without a digest: ${reference}`);
  const text = readFileSync(taskToml, "utf8");
  const lines = text.split("\n");
  let section = "";
  let set = false;
  for (let i = 0; i < lines.length; i++) {
    const header = /^\s*\[([^\]]+)\]\s*$/u.exec(lines[i]!);
    if (header !== null) {
      if (section === "environment" && !set) {
        lines.splice(i, 0, `docker_image = "${reference}"`);
        set = true;
        break;
      }
      section = header[1]!.trim();
      continue;
    }
    if (section === "environment" && /^\s*docker_image\s*=/u.test(lines[i]!)) {
      lines[i] = `docker_image = "${reference}"`;
      set = true;
      break;
    }
  }
  if (!set && section === "environment") {
    lines.push(`docker_image = "${reference}"`);
    set = true;
  }
  if (!set) throw new Error(`${taskToml} has no [environment] section`);
  writeFileSync(taskToml, lines.join("\n"));
}

export function tfEnv(deps: TaskforgeDeps): ToolSpec<{ action: string; profile?: string; lock?: string; dry_run?: boolean; task_toml?: string }> {
  return {
    name: "tf_env",
    description:
      "Images for a TaskFoundry task with wisehub (spec §6.5): plan/lock a Compute Profile (keep it in the task's inputs/compute/<role>/, never in the package), or build the lock on Lavas. After a real build, pass task_toml to write the digest-pinned reference into the candidate package's [environment].docker_image (before Stage03 finalize). Also list the software in environment/resource.json.",
    parameters: {
      action: { type: "string", required: true, enum: ["plan", "lock", "build"], description: "wisehub compute action." },
      profile: { type: "string", description: "compute.yaml (plan, lock)." },
      lock: { type: "string", description: "wisehub.lock.json (build)." },
      dry_run: { type: "boolean", description: "build: render the Lavas request without sending it." },
      task_toml: { type: "string", description: "build: candidate package task.toml to receive the image reference." },
    },
    async execute(args, exec) {
      const bin = deps.config.wisehub.bin;
      let argv: string[];
      let cwd: string | undefined;
      if (args.action === "plan" || args.action === "lock") {
        if (args.profile === undefined) throw new Error(`${args.action} needs profile`);
        argv = [bin, "compute", args.action, "--profile", resolve(args.profile)];
      } else if (args.action === "build") {
        if (args.lock === undefined) throw new Error("build needs lock");
        const lock = resolve(args.lock);
        cwd = dirname(lock);
        argv = [bin, "compute", "build", "--lock", lock, "--backend", "lavas", ...(args.dry_run === true ? ["--dry-run"] : [])];
      } else throw new Error(`unknown action ${args.action}`);
      const result = await runProc(argv, { ...(cwd !== undefined && { cwd }), signal: exec.signal, timeoutMs: 6 * 3600 * 1000 });
      const value = receipt(argv, result);
      const reference = (parseCliJson(result.stdout).result as { reference?: unknown } | undefined)?.reference;
      if (args.action === "build" && args.dry_run !== true && result.code === 0 && args.task_toml !== undefined) {
        if (typeof reference !== "string") return { text: `${value.text}\nno image reference in the build result; task.toml unchanged` };
        setDockerImage(resolve(args.task_toml), reference);
        return { text: `${value.text}\ndocker_image = "${reference}" written to ${resolve(args.task_toml)}`, meta: value.meta };
      }
      return value;
    },
  };
}

export function tfBlind(deps: TaskforgeDeps): ToolSpec<{ action: string; task: string; round?: number; execution_id?: string; dry_run?: boolean }> {
  return {
    name: "tf_blind",
    description:
      "Stage04 execution service on Lavas (taskfoundry-lavas, spec §6.4). `ready` probes and writes a service-ready receipt (then call tf_stage stage04_blind service-ready). `run` starts one fresh-context, isolated, time-limited blind attempt in the background and returns a job id (read it with tf_blind_status; then record the result with tf_stage stage04_blind record). `regrade` rescores the same sealed submission bytes without re-solving.",
    parameters: {
      action: { type: "string", required: true, enum: ["ready", "run", "regrade"], description: "Service action." },
      task: { type: "string", required: true, description: "TaskFoundry task directory." },
      round: { type: "number", description: "run/regrade: scientific round number." },
      execution_id: { type: "string", description: "regrade: the attempt to rescore." },
      dry_run: { type: "boolean", description: "run: render both Lavas job requests without submitting." },
    },
    async execute(args, exec) {
      const config = deps.config.blind.config;
      if (config === undefined || !existsSync(config)) throw new Error("blind.config (taskfoundry-lavas service config) is not configured");
      const argv = [deps.config.blind.bin, args.action, "--task-dir", resolve(args.task), "--config", config];
      if (args.action === "run" || args.action === "regrade") {
        if (typeof args.round !== "number" || !Number.isInteger(args.round) || args.round < 1) throw new Error(`${args.action} needs a positive integer round`);
        argv.push("--round", String(args.round));
      }
      if (args.action === "regrade") {
        if (args.execution_id === undefined) throw new Error("regrade needs execution_id");
        argv.push("--execution-id", args.execution_id);
      }
      if (args.action === "run" && args.dry_run === true) argv.push("--dry-run");
      if (args.action === "run" && args.dry_run !== true) {
        const executionId = newExecutionId();
        argv.push("--execution-id", executionId);
        const task = resolve(args.task);
        const round = args.round!;
        const job = deps.jobs.start(`blind round ${round} ${executionId}`, (signal) => runProc(argv, { signal, timeoutMs: 48 * 3600 * 1000 }));
        job.notes.execution_id = executionId;
        // TaskFoundry's completion alarm, bound to this session, armed once the solver really starts.
        void deps.alarms
          .armWhenStarted(task, round, executionId, exec.sessionId, () => job.state === "running", job.abort.signal)
          .then((value) => (job.notes.alarm = value), (error: unknown) => (job.notes.alarm = { armed: false, reason: error instanceof Error ? error.message : String(error) }));
        return { text: `started ${job.id} (execution ${executionId}): ${argv.join(" ")}\nThe completion alarm is armed when the solver starts; the notification returns to this session. tf_blind_status shows progress.`, meta: { job: job.id, execution_id: executionId } };
      }
      return receipt(argv, await runProc(argv, { signal: exec.signal, timeoutMs: deps.config.timeoutSeconds * 1000 }));
    },
  };
}

export function tfBlindStatus(deps: TaskforgeDeps): ToolSpec<{ job?: string; wait_seconds?: number }> {
  return {
    name: "tf_blind_status",
    description: "State of background blind attempts (all, or one job). With wait_seconds, wait up to that long for the job to finish. A finished job shows the service's output, including the result file to record.",
    parameters: {
      job: { type: "string", description: "Job id from tf_blind run." },
      wait_seconds: { type: "number", description: "Wait for the job, at most this long." },
    },
    async execute(args, exec) {
      // Notifications for this session that the host could not deliver by waking it.
      const mine = deps.alarms.pending().filter((item) => item.sessionId === undefined || item.sessionId === exec.sessionId);
      for (const item of mine) deps.alarms.done(item);
      const notices = mine.length > 0 ? `\n--- blind completion notifications ---\n${mine.map((item) => item.message).join("\n\n")}` : "";
      if (args.job === undefined) return { text: json(deps.jobs.list().map(({ id, label, state, started_at, finished_at, notes }) => ({ id, label, state, started_at, finished_at, ...notes }))) + notices };
      const job = deps.jobs.get(args.job);
      if (job === undefined) throw new Error(`no job ${args.job}`);
      if (job.state === "running" && typeof args.wait_seconds === "number" && args.wait_seconds > 0) {
        await Promise.race([job.done, new Promise((r) => setTimeout(r, Math.min(args.wait_seconds!, 3600) * 1000))]);
      }
      if (job.state === "running") return { text: `${job.id} running since ${job.started_at}\n${json(job.notes)}${notices}` };
      const value = receipt([job.label], job.result!);
      return { text: `${value.text}\n${json(job.notes)}${notices}`, meta: { job: job.id, state: job.state, ...job.notes } };
    },
  };
}
