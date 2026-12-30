/**
 * The agent tools: how to submit with molq, and a look at the jobs Tack's own
 * plugins ran for the calling agent's session.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ComputeConfig } from "./config.js";
import { type ComputeJob, listed } from "./ledger.js";
import type { Molq } from "./molq.js";
import { type ComputeService, describe } from "./service.js";
import { buildSpec } from "./spec.js";

interface Exec {
  agent?: { session: { id: unknown } };
}

const text = { schema: { type: "json" as const }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] };

function sessionOf(exec: Exec): string {
  if (exec.agent === undefined) throw new Error("compute tools need a calling agent: the job belongs to its session");
  return String(exec.agent.session.id);
}

const row = (job: ComputeJob) => `${job.id}  ${job.state.padEnd(9)} ${job.label}${job.dshJobId === undefined ? "" : `  (job ${job.dshJobId})`}`;

async function guide(service: ComputeService, molq: Molq, config: ComputeConfig, exec: Exec): Promise<string> {
  const command = config.molq;
  const known = await molq.preferences();
  const root = await service.projectRootOf(sessionOf(exec));
  return [
    `What this machine's owner set in molq (clusters, budgets, presets with their notes, accounts by project). Follow it; do not work around it:`,
    JSON.stringify(known),
    `Submit, with the script inside the spec (no script file, no job directory of your own):`,
    `  ${command} job submit <cluster> --project-root ${root} --request-key <key> [--preset <name>] --spec @- <<'EOF'`,
    `  ${JSON.stringify(buildSpec({ argv: ["bash", "-c", "<script>"], name: "<name>", cwd: "<dir>", gpus: 1 }))}`,
    `Build the JSON with jq (--arg script "$script") so the script is quoted right; leave accelerators out when the job needs no GPU. A second submit with the same request key finds the same job. Keep .result.ref of the answer (one line of JSON): it names the job.`,
    `Wait: ${command} job wait --ref '<ref>' --timeout <seconds> (exit 0: succeeded). State and exit code: ${command} job status --ref '<ref>'. Stop: ${command} job cancel --ref '<ref>'. Running jobs: ${command} job list <cluster> --project-root ${root}.`,
    `A job in state queued waits for its turn, on the cluster or under a budget: wait for it, do not submit it again.`,
    `Output: ${command} job logs --ref '<ref>' [--stream stdout|stderr|gpu|watchdog] (.result.text; molq keeps it 3 days, the last part when it is very long). Files the job wrote in its own directory: ${root}/.molq/jobs/<run_id>/, removed after 7 days without a change. Copy what must stay.`,
  ].join("\n");
}

export function computeTools(service: ComputeService, molq: Molq, config: () => ComputeConfig): unknown[] {
  return [
    defineTool({
      name: "compute_guide",
      description: "How to run something on this machine's compute clusters: the exact molq commands, and the clusters, budgets, presets and accounts its owner set in molq. Read it before the first job. Jobs are submitted with molq from the shell and in no other way.",
      parameters: {},
      output: text,
      execute: async (_args: unknown, exec: Exec) => ({ text: await guide(service, molq, config(), exec) }) as never,
    } as never),
    defineTool({
      name: "compute_status",
      description: "Compute jobs of this session (no id), or one job by id: state, molq's diagnostic, and where its results are staged.",
      parameters: { id: { type: "string" }, all: { type: "boolean", description: "Every session's jobs, not only this one's." } },
      output: text,
      execute: async (args: { id?: string; all?: boolean }, exec: Exec) => {
        if (args.id !== undefined) {
          const job = service.get(args.id);
          if (job === undefined) throw new Error(`no compute job ${args.id}`);
          return { text: describe(job), job } as never;
        }
        const jobs = service.list(args.all === true ? {} : { sessionId: sessionOf(exec) });
        return { text: jobs.length === 0 ? "no compute jobs" : jobs.map(row).join("\n"), jobs: jobs.map(listed) } as never;
      },
    } as never),
    defineTool({
      name: "compute_cancel",
      description: "Cancel a compute job (molq cancels it on the cluster).",
      parameters: { id: { type: "string", required: true } },
      output: text,
      execute: async (args: { id: string }) => ({ text: describe(await service.cancel(args.id)) }) as never,
    } as never),
    defineTool({
      name: "compute_logs",
      description: "A compute job's stdout, stderr, gpu samples, or watchdog verdict, as molq reads it from the cluster.",
      parameters: { id: { type: "string", required: true }, stream: { type: "string", enum: ["stdout", "stderr", "gpu", "watchdog"] } },
      output: text,
      execute: async (args: { id: string; stream?: "stdout" | "stderr" | "gpu" | "watchdog" }) => ({ text: await service.logs(args.id, args.stream ?? "stdout") }) as never,
    } as never),
  ];
}
