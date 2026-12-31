/**
 * The execution service of a flow task's Stage04 (docs/specs/question-flow.md
 * §2): the plugin's solver and verifier jobs act as the service, and this
 * module writes what the service hands to taskforge_blind — the readiness receipt
 * (`service-ready`) and one result file per attempt (`record`), in the
 * Stage04 format. Recording them stays the controller's step.
 *
 *   <revision>/trace/validation/service/tack-session.json            readiness receipt
 *   <revision>/trace/validation/service/blind/round-NN/stage04-result.json   attempt result
 */
import { CLAIM } from "../flow/claims.js";
import { failedRun, validSample } from "../flow/validation.js";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join, relative } from "node:path";
import type { TaskforgeConfig } from "../shared/config.js";
import { readJson, writeJson } from "../shared/task.js";
import { roundDirs, roundPackage, roundResult, serviceDir, type RoundResult } from "./index.js";

export const RECEIPT_FILE = "tack-session.json";
export const RESULT_FILE = "stage04-result.json";

interface Receipt {
  ready: true;
  session_id: string;
  service_id: string;
  package_sha256: string;
  runtime: Record<string, unknown>;
  ready_at: string;
}

/** What a round's verifier wrote: each run in a directory of its own; in rounds graded before that, directly under verification/. */
export function verificationDir(dir: string, result: Pick<RoundResult, "verifier_run">): string {
  const own = join(dir, "verification", result.verifier_run ?? "");
  return existsSync(own) ? own : join(dir, "verification");
}

/** The session of the current package's receipt, if the service was readied for it. */
export function serviceSession(task: string, version: number, digest: string): string | undefined {
  const receipt = readJson<Receipt>(join(serviceDir(task, version), RECEIPT_FILE));
  return receipt?.package_sha256 === digest ? receipt.session_id : undefined;
}

/** Ready the service for the current package: one session per package, kept across calls. `effort`: the plan's own (null: none), kept by a changed package; else the configuration's. */
export function serviceReady(config: TaskforgeConfig, task: string, solver: { harness: string; model: string; effort?: string | null }): Record<string, unknown> {
  const pkg = roundPackage(task);
  const path = join(serviceDir(task, pkg.frozen.version), RECEIPT_FILE);
  const existing = readJson<Receipt>(path);
  const same = existing?.package_sha256 === pkg.frozen.digest;
  const plan = pkg.protocol.plan;
  const effort = solver.effort === undefined ? config.solver.effort ?? null : solver.effort;
  const researcher = pkg.config.researcher as Record<string, unknown> | undefined;
  const models = plan?.models.length ? plan.models : [String(researcher?.model ?? solver.model)];
  const harness = String(researcher?.harness ?? solver.harness);
  if (plan && (!models[0] || (pkg.config.execution as Record<string, unknown>).mode === "author-only")) throw new Error("validation requires a solver and a validation scope");
  if (plan && same && (existing.runtime.config_sha256 !== pkg.configSha256 || existing.runtime.solver_harness !== harness ||
      JSON.stringify(existing.runtime.models) !== JSON.stringify(models) || existing.runtime.effort !== effort)) throw new Error("the service session is already bound to another validation plan");
  const receipt: Receipt = {
    ready: true,
    session_id: same ? existing!.session_id : `tack-${randomUUID()}`,
    service_id: "taskforge",
    package_sha256: pkg.frozen.digest,
    runtime: { solver_harness: harness, solver_model: models[0], models, effort, config_sha256: pkg.configSha256, timeout_sec: pkg.timeout, isolation: "one fresh container job per attempt; separate verifier job" },
    ready_at: same ? existing!.ready_at : new Date().toISOString(),
  };
  writeJson(path, receipt);
  return { ready: true, receipt: path, session_id: receipt.session_id, next: `taskforge_blind action=service-ready task_dir=${task} receipt=${path}` };
}

/**
 * The Stage04 result of each settled blind round, in round-directory order.
 * Scored rounds are the scientific rounds 1, 2, ...; a platform failure uses
 * no round (it carries the next number, as Stage04 records it). Numbering
 * stops at the first round that is not settled, so a later round is never
 * numbered before an earlier one; only a planned round that waits for its
 * verifier is passed over. `kept` holds the results written before, by index:
 * a recorded number is not given to another round.
 */
export function stage04Results(results: RoundResult[], sessionId: string, digest: string, timeout: number, kept: ({ round: number; status: string } | undefined)[] = []): { index: number; result: Record<string, unknown> }[] {
  const out: { index: number; result: Record<string, unknown> }[] = [];
  let scientific = kept.filter((item) => item?.status === "completed").length;
  for (const [index, round] of results.entries()) {
    const base = {
      execution_id: round.solver_run, submitted: round.submitted,
      model: round.model, harness: round.harness, attempt: round.attempt,
      service_session_id: sessionId,
      package_sha256: digest,
      elapsed_sec: Math.min(round.elapsed_sec ?? 0, timeout),
      solver_context: "fresh",
    };
    if (round.status === "claim") {
      out.push({ index, result: { ...base, round: kept[index]?.round ?? scientific + 1, status:"completed", score:-1, termination:"finished", submission_status:CLAIM } });
      break;
    }
    if (validSample(round) && round.reward !== undefined) {
      const known = kept[index]?.status === "completed" ? kept[index] : undefined;
      if (known === undefined) scientific += 1;
      out.push({ index, result: { round: known?.round ?? scientific, status: "completed", score: round.reward, termination: round.termination === "time_limit" ? "time_limit" : "finished", ...base } });
    } else if (round.status === "platform_failure" || (round.task_config_sha256 && failedRun(round))) {
      out.push({ index, result: { round: kept[index]?.round ?? scientific + 1, status: "platform_failure", reason: round.reason ?? null, ...base } });
    } else if (!(round.task_config_sha256 && round.status === "pending_verifier")) break;
  }
  return out;
}

/** Write the result files of a flow revision's blind rounds; returns the paths, relative to the task. */
export function writeStage04Results(task: string, version: number): string[] {
  const pkg = roundPackage(task, version);
  const session = serviceSession(task, version, pkg.frozen.digest);
  if (session === undefined) return [];
  const dirs = roundDirs(task, version, "blind");
  const results = dirs.map((dir) => roundResult(dir));
  const settled = results.findIndex((item) => item === undefined);
  const known = (settled === -1 ? results : results.slice(0, settled)) as RoundResult[];
  const kept = pkg.protocol.plan ? dirs.map((dir) => readJson<{ round: number; status: string }>(join(dir, RESULT_FILE))) : [];
  return stage04Results(known, session, pkg.frozen.digest, pkg.timeout, kept).map(({ index, result }) => {
    const dir = dirs[index]!;
    const path = join(dir, RESULT_FILE);
    const full = { ...result, submission: relative(task, join(dir, "artifacts", result.submission_status === CLAIM ? "outputs" : "")), diagnostics: relative(task, existsSync(join(dir, "verification")) ? verificationDir(dir, known[index]!) : join(dir, "logs")) };
    writeJson(path, full);
    return relative(task, path);
  });
}
