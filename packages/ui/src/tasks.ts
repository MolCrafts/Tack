/**
 * `tackTasks`: which Tack plugin tasks a session owns, as a session
 * projection the browser receives pushed (docs/specs/normalization.md).
 *
 * Every Tack plugin task runs as a DSH job owned by its session (kind
 * `compute`, `autodev`, `superagent`, `taskforge`, `research`), and DSH logs
 * each job's `job/registered` and `job/settled` in that session. The fold
 * reads only those official events, so the binding needs no record of its
 * own and survives restarts with the log. The browser opens each kind's
 * right-sidebar tab when the session is opened.
 */
import { z } from "zod";

/** Job kinds that are Tack plugin tasks; each names the right-sidebar tab kind that shows it. */
export const TACK_TASK_KINDS: readonly string[] = ["compute", "autodev", "superagent", "taskforge", "research"];

export const KEY = "tackTasks";

const taskSchema = z.object({ jobId: z.string(), kind: z.string(), label: z.string(), status: z.enum(["running", "completed", "killed", "failed"]), startedAt: z.number().optional() });
export const stateSchema = z.object({ tasks: z.array(taskSchema) });
export const viewSchema = z.object({ kinds: z.array(z.string()), running: z.number(), tasks: z.array(taskSchema) });

export type TackTask = z.infer<typeof taskSchema>;
export type TackTasksState = z.infer<typeof stateSchema>;
export type TackTasksView = z.infer<typeof viewSchema>;

const EMPTY: TackTasksState = { tasks: [] };
const MAX_TASKS = 50;

interface SessionEvent {
  type: string;
  data?: unknown;
}

function field(data: unknown, name: string): unknown {
  return typeof data === "object" && data !== null ? (data as Record<string, unknown>)[name] : undefined;
}

/** Synchronous and pure; returns the same state for every event it does not concern. */
export function applyEvent(state: TackTasksState, event: SessionEvent): TackTasksState {
  if (event.type !== "job/registered" && event.type !== "job/settled") return state;
  const kind = field(event.data, "kind"), jobId = field(event.data, "jobId");
  if (typeof kind !== "string" || typeof jobId !== "string" || !TACK_TASK_KINDS.includes(kind)) return state;
  if (event.type === "job/registered") {
    if (state.tasks.some((task) => task.jobId === jobId)) return state;
    const label = field(event.data, "label"), startedAt = field(event.data, "startedAt");
    const task: TackTask = { jobId, kind, label: typeof label === "string" ? label : kind, status: "running", ...(typeof startedAt === "number" && { startedAt }) };
    return { tasks: [...state.tasks, task].slice(-MAX_TASKS) };
  }
  const status = field(event.data, "status");
  const settled = status === "completed" || status === "killed" || status === "failed" ? status : "failed";
  if (!state.tasks.some((task) => task.jobId === jobId && task.status !== settled)) return state;
  return { tasks: state.tasks.map((task) => (task.jobId === jobId ? { ...task, status: settled } : task)) };
}

/** The client view: the kinds this session owns (its tabs), how many are running, and the tasks. */
export function view(state: TackTasksState): TackTasksView {
  const kinds = [...new Set(state.tasks.map((task) => task.kind))];
  return { kinds, running: state.tasks.filter((task) => task.status === "running").length, tasks: state.tasks };
}

export const definition = {
  key: KEY,
  stateSchema,
  stateVersion: 1,
  init: () => EMPTY,
  apply: applyEvent,
  wire: { viewSchema, view },
};
