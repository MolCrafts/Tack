/**
 * Spur runs started here, written in molab's workspace format (`@tack/lab`), so
 * that molab's workbench shows them after the process is gone: one execution per
 * run, with a task per phase and agent, the log, the progress of each phase
 * (`metrics.mlp.jsonl`, drawn on the phase's node) and `out/result.json`. The
 * workspace is the one that encloses the session's directory, else the DSH
 * workspace that contains it.
 */
import { join } from "node:path";
import { hideRecords, openWorkspace, resolveWorkspaceRoot, writeAtomic, type Execution, type TaskStatus, type TerminalStatus } from "@tack/lab";
import { runProgress } from "./progress.js";
import type { RunAgent, RunView } from "./runs.js";

/** What the board reports for one recorded run. */
export interface RunRecord {
  phase(title: string): void;
  agentStart(agent: RunAgent): void;
  agentEnd(agent: RunAgent): void;
  line(text: string): void;
  end(run: RunView): void;
}

/** Opens a record for a run started here; undefined when it has no workspace. */
export type RunRecorder = (run: RunView) => RunRecord | undefined;

const AUTHOR = { id: "tack-spur", type: "software" as const, name: "Tack spur" };
const AGENT_STATUS: Record<RunAgent["outcome"], TaskStatus> = { running: "running", completed: "completed", failed: "failed", cancelled: "skipped" };
const SEAL: Record<Exclude<RunView["status"], "running">, TerminalStatus> = { completed: "succeeded", cancelled: "cancelled", error: "failed" };

/** Record runs in the workspace of the session that started them; `workspaces` lists DSH's workspace directories. */
export function labRecorder(workspaces: () => readonly string[], warn: (message: string) => void = () => undefined): RunRecorder {
  return (run) => {
    const saved = run.saved;
    if (saved === undefined) return undefined;
    const root = resolveWorkspaceRoot(saved.cwd, workspaces());
    if (root === undefined) return undefined;
    // It refuses a directory whose index.md is the project's own: then nothing is to be hidden there either.
    const workspace = openWorkspace(root);
    hideRecords(root);
    const experiment = workspace.project("spur", { description: "Spur runs on DSH's workflow engine" }).experiment(run.name, { description: run.description });
    const execution: Execution = experiment.run({}).start({
      createdBy: AUTHOR,
      workflowName: run.name,
      executor: { plugin: "@tack/spur", dsh_session_id: saved.sessionId, workflow_run: run.id, provider: saved.provider, ...(saved.jobId !== undefined && { job_id: saved.jobId }) },
      tasks: run.phases.map((phase) => ({ id: phase.title, type: "phase" })),
    });
    run.journalLocation = { root, execution: execution.id };
    const stop = execution.keepAlive();
    let current: string | undefined;
    // The last progress written per phase, so a sample is appended only when it moves.
    const reported = new Map<string, string>();
    const progress = (): void => {
      for (const phase of runProgress(run).phases) {
        if (phase.total === 0) continue;
        const mark = `${phase.wave}:${phase.current}/${phase.total}`;
        if (reported.get(phase.phase) === mark) continue;
        reported.set(phase.phase, mark);
        execution.scalar("progress", phase.current / phase.total, phase.current, { task: phase.phase, progress_total: phase.total, wave: phase.wave, unit: phase.unit });
      }
    };
    let incomplete = false;
    // The board hands its live view of the run here, so each event sees everything before it.
    const guard = (work: () => void): void => {
      try {
        if (execution.sealed) return;
        progress();
        work();
      } catch (error) {
        // A record that cannot be written never stops the run; one that has a hole says so once.
        if (!incomplete) warn(`the record of run ${run.id} in ${root} is incomplete: ${error instanceof Error ? error.message : String(error)}`);
        incomplete = true;
      }
    };
    return {
      phase: (title) =>
        guard(() => {
          if (current !== undefined && current !== title) execution.task(current, { status: "completed" });
          current = title;
          execution.task(title, { status: "running", type: "phase" });
        }),
      // An agent may work for another phase than the run is in.
      agentStart: ({ seq, label, phase }) => guard(() => execution.task(`agent-${seq}`, { status: "running", type: "agent", reason: label, config: phase === undefined ? {} : { phase } })),
      agentEnd: ({ seq, outcome }) => guard(() => execution.task(`agent-${seq}`, { status: AGENT_STATUS[outcome] })),
      line: (text) => guard(() => execution.log(text)),
      end: ({ status, agents, value, error }) => {
        guard(() => {
          if (current !== undefined) execution.task(current, { status: status === "completed" ? "completed" : "failed" });
          for (const { seq, outcome } of agents) if (outcome === "running" || outcome === "cancelled") execution.task(`agent-${seq}`, { status: "skipped" });
          if (value !== undefined) writeAtomic(join(execution.dir, "out", "result.json"), `${JSON.stringify(value, null, 2)}\n`);
          execution.seal(SEAL[status as keyof typeof SEAL], error);
        });
        stop();
      },
    };
  };
}
