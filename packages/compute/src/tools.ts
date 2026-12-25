/**
 * The agent tools. Each binds the job to the calling agent's session; the
 * job then shows in that session's Jobs control, and job_wait / job_output
 * follow it like any background job.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import { type ComputeJob, listed } from "./ledger.js";
import { type ComputeService, describe } from "./service.js";

interface Exec {
  agent?: { session: { id: unknown } };
}

const text = { schema: { type: "json" as const }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] };

function sessionOf(exec: Exec): string {
  if (exec.agent === undefined) throw new Error("compute tools need a calling agent: the job belongs to its session");
  return String(exec.agent.session.id);
}

const row = (job: ComputeJob) => `${job.id}  ${job.state.padEnd(9)} ${job.label}${job.dshJobId === undefined ? "" : `  (job ${job.dshJobId})`}`;

export function computeTools(service: ComputeService): unknown[] {
  return [
    defineTool({
      name: "compute_submit",
      description:
        "Submit a compute job through molq to a registered cluster (default: the one for GPUs and large jobs; never on this host). The job belongs to this session: it appears in the session's Jobs control as a background job; wait for it with job_wait on the returned job id, read progress with job_output. Give argv (the command, run in the job's own directory <project_root>/.molq/jobs/<run>/, the only directory staged back, so write results there) with image, read-only mounts (sources under the cluster's shared roots) and resources, or a full molq spec. Pass request_key so a retry after a crash finds the same job.",
      parameters: {
        label: { type: "string", required: true, description: "Short name for the job." },
        argv: { type: "array", items: { type: "string" }, description: "The command, e.g. [\"bash\", \"/job/run.sh\"]." },
        spec: { type: "json", description: "A full molq job spec instead of argv and the fields below." },
        image: { type: "string", description: "repo@sha256:... (default: compute.json defaultImage)." },
        mounts: { type: "array", items: { type: "object", properties: { source: { type: "string" }, target: { type: "string" } }, required: ["source", "target"] }, description: "Read-only bind mounts." },
        env: { type: "object", additionalProperties: true, description: "Environment variables in the job." },
        gpus: { type: "number" },
        cpus: { type: "number" },
        memory_gib: { type: "number" },
        time_limit_seconds: { type: "number" },
        project_root: { type: "string", description: "molq project root (default: a fresh directory in .tack/jobs of this session's project)." },
        cluster: { type: "string", description: "A registered cluster by name, when the job must not go to the default one." },
        cwd: { type: "string", description: "Where the command starts, on a cluster that runs jobs on the machine itself (no image, no mounts)." },
        request_key: { type: "string", description: "Idempotency key." },
      },
      output: text,
      execute: async (args: Record<string, unknown>, exec: Exec) => {
        const job = await service.submit({
          label: String(args.label),
          sessionId: sessionOf(exec),
          plugin: "agent",
          ...(args.argv !== undefined && { argv: args.argv as string[] }),
          ...(args.spec !== undefined && { spec: args.spec as Record<string, unknown> }),
          ...(args.image !== undefined && { image: String(args.image) }),
          ...(args.mounts !== undefined && { mounts: args.mounts as { source: string; target: string }[] }),
          ...(args.env !== undefined && { env: args.env as Record<string, string> }),
          ...(args.gpus !== undefined && { gpus: Number(args.gpus) }),
          ...(args.cpus !== undefined && { cpus: Number(args.cpus) }),
          ...(args.memory_gib !== undefined && { memory_gib: Number(args.memory_gib) }),
          ...(args.time_limit_seconds !== undefined && { time_limit_seconds: Number(args.time_limit_seconds) }),
          ...(args.project_root !== undefined && { projectRoot: String(args.project_root) }),
          ...(args.cluster !== undefined && { cluster: String(args.cluster) }),
          ...(args.cwd !== undefined && { cwd: String(args.cwd) }),
          ...(args.request_key !== undefined && { requestKey: String(args.request_key) }),
        });
        return { text: `${describe(job)}${job.dshJobId === undefined ? "" : `\nbackground job ${job.dshJobId}: wait with job_wait.`}`, job } as never;
      },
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
      description: "A compute job's stdout or stderr, as molq reads it from the cluster.",
      parameters: { id: { type: "string", required: true }, stream: { type: "string", enum: ["stdout", "stderr"] } },
      output: text,
      execute: async (args: { id: string; stream?: "stdout" | "stderr" }) => ({ text: await service.logs(args.id, args.stream ?? "stdout") }) as never,
    } as never),
  ];
}
