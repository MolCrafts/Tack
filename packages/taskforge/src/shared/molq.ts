/**
 * Compute, through Tack's one route (docs/specs/normalization.md): every job
 * goes to `@tack/compute`'s service, which submits it with molq,
 * keeps it in its ledger and carries it in its DSH
 * session. Taskforge reads job state from that ledger and never runs molq
 * itself. In tack web the service is the host's own (`ctx.get("tackCompute")`,
 * installed by ../dsh.ts); tests install one of their own with `useCompute`.
 *
 * The replies keep molq's shapes (`{ref, snapshot}`, `{snapshots: [...]}`), so
 * the flow code reads them as before.
 */
import type { ComputeJob, ComputeService } from "@tack/compute";
import type { TaskforgeConfig } from "./config.js";

export interface MolqReply {
  ok: boolean;
  result?: Record<string, unknown>;
  error?: { kind?: string; message?: string; context?: unknown } & Record<string, unknown>;
  raw?: string;
}

/** The slice of the compute service taskforge uses. */
export type ComputePort = Pick<ComputeService, "submit" | "get" | "byRef" | "cancel" | "logs" | "image">;

/** Who a job belongs to: the flow task, and the DSH session that task is bound to. */
export interface JobOwner {
  label: string;
  task: string;
  /** The controller's harness session id, when a tool submitted it. */
  harnessSessionId?: string;
}

let port: ComputePort | undefined;
let sessionFor: (owner: JobOwner) => Promise<string | undefined> = async () => undefined;

/** Install the compute service (and how a job's DSH session is found); returns the uninstaller. */
export function useCompute(service: ComputePort, sessions?: (owner: JobOwner) => Promise<string | undefined>): () => void {
  port = service;
  if (sessions !== undefined) sessionFor = sessions;
  return () => {
    if (port === service) port = undefined;
    sessionFor = async () => undefined;
  };
}

function compute(): ComputePort {
  if (port === undefined) throw new Error("taskforge computes through @tack/compute, which runs in `tack web`: start the batch there (`tack taskforge batch run`)");
  return port;
}

/** The ledger's state in molq's words. */
const MOLQ_STATE: Record<ComputeJob["state"], string> = { submitting: "submitted", queued: "queued", running: "running", completed: "succeeded", failed: "failed", cancelled: "cancelled", lost: "lost" };
const TERMINAL_STATES = new Set(["completed", "failed", "cancelled", "lost"]);

function snapshotOf(job: ComputeJob): Record<string, unknown> {
  return {
    state: MOLQ_STATE[job.state],
    raw_state: job.rawState ?? null,
    terminal: TERMINAL_STATES.has(job.state),
    exit_code: job.exitCode ?? null,
    ...(job.diagnostic !== undefined && { native_diagnostic: job.diagnostic }),
    ...(job.error !== undefined && { error: job.error }),
    compute_job: job.id,
  };
}

/** The ledger's job behind molq's ref, or behind its own id: all it has until molq confirms the submission. */
function find(ref: Record<string, unknown>): ComputeJob | undefined {
  return compute().byRef(ref) ?? (typeof ref.run_id === "string" ? compute().get(ref.run_id) : undefined);
}

/** The error kind of a job that is not in the ledger. */
export const MISSING = "missing";
const unknown = (ref: Record<string, unknown>): MolqReply => ({ ok: false, error: { kind: MISSING, message: `the compute ledger has no job ${String(ref.run_id)}` } });

export async function submitJob(config: TaskforgeConfig, projectRoot: string, spec: Record<string, unknown>, requestKey: string, owner?: JobOwner): Promise<MolqReply> {
  const service = compute();
  const label = owner?.label ?? String((spec.scheduling as { name?: unknown } | undefined)?.name ?? "taskforge");
  const sessionId = (owner !== undefined ? await sessionFor(owner) : undefined) ?? "";
  try {
    const job = await service.submit({ label, sessionId, plugin: "taskforge", projectRoot, spec, requestKey, ...(config.cluster !== undefined && { cluster: config.cluster }) });
    // Handed over, but molq has not confirmed it: the service keeps asking with the same request key, so it is not submitted again here.
    const ref = job.ref ?? (job.state === "submitting" ? { run_id: job.id } : undefined);
    if (ref === undefined) return { ok: false, error: { message: job.error ?? "the compute service could not submit the job" } };
    return { ok: true, result: { ref, snapshot: snapshotOf(job) } };
  } catch (error) {
    return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

/** The job's state as the compute ledger has it (the service polls molq). */
export async function jobStatus(_config: TaskforgeConfig, ref: Record<string, unknown>): Promise<MolqReply> {
  const job = find(ref);
  if (job === undefined) return unknown(ref);
  return { ok: true, result: { ...(job.ref !== undefined && { ref: job.ref }), snapshots: [snapshotOf(job)] } };
}

export async function jobCancel(_config: TaskforgeConfig, ref: Record<string, unknown>): Promise<MolqReply> {
  const service = compute();
  const job = find(ref);
  if (job === undefined) return unknown(ref);
  try {
    return { ok: true, result: { snapshot: snapshotOf(await service.cancel(job.id)) } };
  } catch (error) {
    return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

export async function jobLogs(_config: TaskforgeConfig, ref: Record<string, unknown>, stream: "stdout" | "stderr"): Promise<MolqReply> {
  const service = compute();
  const job = find(ref);
  if (job === undefined) return unknown(ref);
  try {
    return { ok: true, result: { stream, text: await service.logs(job.id, stream) } };
  } catch (error) {
    return { ok: false, error: { message: error instanceof Error ? error.message : String(error) } };
  }
}

export function buildImage(config: TaskforgeConfig, profile: Record<string, unknown>, lock?: Record<string, unknown>): Promise<MolqReply> {
  return compute().image(config.cluster, "build", { profile, ...(lock !== undefined && { lock }) });
}

export function planImage(config: TaskforgeConfig, profile: Record<string, unknown>): Promise<MolqReply> {
  return compute().image(config.cluster, "plan", { profile });
}

export function resolveImage(config: TaskforgeConfig, reference: string): Promise<MolqReply> {
  return compute().image(config.cluster, "resolve", { reference });
}

/** A molq snapshot's state facts, from `job status` (or a snapshot list). */
export interface JobFacts {
  state: string;
  terminal: boolean;
  exitCode: number | null;
  cleanupVerified?: boolean;
  /** What the ledger says went wrong. */
  error?: string;
  diagnostic?: unknown;
}

const TERMINAL = new Set(["succeeded", "failed", "cancelled", "timed_out", "lost"]);

/** `job status` answers `{snapshots: [one per ref]}`; `job submit` answers `{ref, snapshot}`. */
export function jobFacts(result: Record<string, unknown> | undefined): JobFacts | undefined {
  if (result === undefined) return undefined;
  const snapshots = result.snapshots as Record<string, unknown>[] | undefined;
  const job = (Array.isArray(snapshots) ? snapshots[0] : (result.snapshot as Record<string, unknown> | undefined)) ?? result;
  if (job === undefined) return undefined;
  const state = typeof job.state === "string" ? job.state : undefined;
  if (state === undefined) return undefined;
  const diagnostic = job.native_diagnostic as Record<string, unknown> | undefined;
  return {
    state,
    terminal: job.terminal === true || (job.terminal === undefined && TERMINAL.has(state)),
    exitCode: typeof job.exit_code === "number" ? job.exit_code : null,
    ...(typeof diagnostic?.cleanup_verified === "boolean" && { cleanupVerified: diagnostic.cleanup_verified }),
    ...(typeof job.error === "string" && { error: job.error }),
    ...(diagnostic !== undefined && { diagnostic }),
  };
}
