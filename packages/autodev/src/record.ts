/**
 * Autodev runs started here, written in molab's workspace format
 * (`@tack/lab`) so molab's workbench shows them, and they outlive the process
 * (the Autodev panel's board is in memory):
 *
 *     <workspace>/projects/autodev/experiments/<workflow>/runs/<run>/executions/eNN/
 *       execution.json      status; executor.dsh_session_id, workflow run id, provider, job
 *       workflow.json       one task per phase and per agent() call
 *       run.log             the run's log lines
 *       metrics.mlp.jsonl   each phase's progress in the current wave
 *                           (`tags.task` = the phase, `tags.progress_total`),
 *                           which molab draws on the phase's node
 *       out/result.json     the return value of a completed run
 *
 * The workspace follows the session: the molab workspace enclosing its
 * working directory, else the DSH workspace containing it.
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

const AUTHOR = { id: "tack-autodev", type: "software" as const, name: "Tack autodev" };
const AGENT_STATUS: Record<RunAgent["outcome"], TaskStatus> = { running: "running", completed: "completed", failed: "failed", cancelled: "skipped" };
const SEAL: Record<Exclude<RunView["status"], "running">, TerminalStatus> = { completed: "succeeded", cancelled: "cancelled", error: "failed" };

/** Record runs in the workspace of the session that started them; `workspaces` lists DSH's workspace directories. */
export function labRecorder(workspaces: () => readonly string[], warn: (message: string) => void = () => undefined): RunRecorder {
  return (run) => {
    const saved = run.saved;
    if (saved === undefined) return undefined;
    const root = saved.labRoot ?? resolveWorkspaceRoot(saved.cwd, workspaces());
    if (root === undefined) return undefined;
    // It refuses a directory whose index.md is the project's own: then nothing is to be hidden there either.
    const workspace = openWorkspace(root);
    hideRecords(root);
    const target = workspace
      .project("autodev", { description: "Autodev runs on DSH's workflow engine" })
      .experiment(run.name, { description: run.description })
      .run(saved.labRoot ? { series: run.id } : {});
    const execution: Execution = target.start({
      createdBy: AUTHOR,
      workflowName: run.name,
      executor: {
        plugin: "@tack/autodev",
        dsh_session_id: saved.sessionId,
        workflow_run: run.id,
        provider: saved.provider,
        ...(saved.jobId !== undefined && { job_id: saved.jobId }),
      },
      tasks: run.phases.map((phase) => ({ id: phase.title, type: "phase" })),
    });
    run.journalLocation = { root, execution: execution.id };
    const stop = execution.keepAlive();
    let current: string | undefined;
    // The last progress written per phase, so a sample is appended only when it moves.
    const reported = new Map<string, string>();
    const progress = (view: RunView): void => {
      for (const phase of runProgress(view).phases) {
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
        if (!execution.sealed) {
          work();
          if (!execution.sealed) progress(run);
        }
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
      agentStart: (agent) => guard(() => execution.task(`agent-${agent.seq}`, {
        status: "running", type: "agent", reason: agent.label,
        // Parallel agent calls can explicitly override the script's current phase.
        config: agent.phase === undefined ? {} : { phase: agent.phase },
      })),
      agentEnd: (agent) => guard(() => execution.task(`agent-${agent.seq}`, { status: AGENT_STATUS[agent.outcome] })),
      line: (text) => guard(() => execution.log(text)),
      end: (view) => {
        guard(() => {
          if (view.status === "running") return;
          if (current !== undefined) execution.task(current, { status: view.status === "completed" ? "completed" : "failed" });
          for (const agent of view.agents) if (agent.outcome === "running" || agent.outcome === "cancelled") execution.task(`agent-${agent.seq}`, { status: "skipped" });
          progress(view);
          if (view.value !== undefined) writeAtomic(join(execution.dir, "out", "result.json"), `${JSON.stringify(view.value, null, 2)}\n`);
          execution.seal(SEAL[view.status], view.error);
        });
        stop();
      },
    };
  };
}
