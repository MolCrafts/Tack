/**
 * The agent tools: how to submit with molq, and a look at the jobs Tack's own
 * plugins ran for the calling agent's session.
 */
import { defineTool } from "@deepseek-ai/dsh-tools";
import type { ComputeConfig } from "./config.js";
import { type ComputeJob, listed } from "./ledger.js";
import { molqClient } from "./serve.js";
import { type ComputeService, describe } from "./service.js";
import { buildSpec, clusterOf } from "./spec.js";

interface Exec {
  agent?: { session: { id: unknown } };
}

const text = { schema: { type: "json" as const }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] };

function sessionOf(exec: Exec): string {
  if (exec.agent === undefined) throw new Error("compute tools need a calling agent: the job belongs to its session");
  return String(exec.agent.session.id);
}

const row = (job: ComputeJob) => `${job.id}  ${job.state.padEnd(9)} ${job.label}${job.dshJobId === undefined ? "" : `  (job ${job.dshJobId})`}`;

async function guide(service: ComputeService, config: ComputeConfig, exec: Exec): Promise<string> {
  const { command, cluster, image } = molqClient(config);
  if (cluster === undefined) return `No cluster is registered: a person runs \`tack compute register\` once (${config.path}).`;
  const root = await service.projectRootOf(sessionOf(exec));
  const clusters = [...new Set([cluster, ...Object.keys(config.clusters)])].map((name) => clusterOf(config, name));
  const spec = (container: boolean, name: string) => JSON.stringify(buildSpec({ argv: ["bash", "-c", "<script>"], name: "<name>", ...(container ? { image: image ?? "<repo@sha256:...>", mounts: [{ source: "<dir on shared storage>", target: "/src" }], gpus: 1 } : { cwd: "<dir>" }) }, image, { name, container }));
  return [
    `Clusters: ${clusters.map((c) => `${c.name}${c.name === cluster ? " (default)" : ""}: ${c.container ? "jobs run in an image" : "a plain machine, no image and no mounts"}`).join("; ")}.`,
    `Submit, with the script inside the spec (no script file, no job directory of your own):`,
    `  ${command} job submit <cluster> --project-root ${root} --request-key <key> --spec @- <<'EOF'`,
    ...clusters.map((c) => `  ${c.name}: ${spec(c.container, c.name)}`),
    `Build the JSON with jq (--arg script "$script") so the script is quoted right. A second submit with the same request key finds the same job. Keep .result.ref of the answer (one line of JSON): it names the job.`,
    `Wait: ${command} job wait --ref '<ref>' --timeout <seconds> (exit 0: succeeded). State and exit code: ${command} job status --ref '<ref>'. Stop: ${command} job cancel --ref '<ref>'. Running jobs: ${command} job list <cluster> --project-root ${root}.`,
    `Output: ${root}/.molq/jobs/<run_id>/ has stdout, stderr and what the job wrote in its own directory. It is removed 3 days after the job ended: copy what must stay.`,
  ].join("\n");
}

export function computeTools(service: ComputeService, config: () => ComputeConfig): unknown[] {
  return [
    defineTool({
      name: "compute_guide",
      description: "How to run something on this machine's compute clusters: the exact molq commands, the clusters and the default image. Read it before the first job. Jobs are submitted with molq from the shell and in no other way.",
      parameters: {},
      output: text,
      execute: async (_args: unknown, exec: Exec) => ({ text: await guide(service, config(), exec) }) as never,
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
