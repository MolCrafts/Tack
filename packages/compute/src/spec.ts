/**
 * A molq job spec from the few fields a caller names: argv, cwd, env and
 * resources. A caller with a full spec passes it through unchanged.
 */
export interface JobRequest {
  argv?: string[];
  spec?: Record<string, unknown>;
  env?: Record<string, string>;
  gpus?: number;
  cpus?: number;
  memory_gib?: number;
  time_limit_seconds?: number;
  name?: string;
  /** Where the command starts; without it, in the job's own run directory. */
  cwd?: string;
}

export function buildSpec(request: JobRequest): Record<string, unknown> {
  if (request.spec !== undefined) return request.spec;
  if (request.argv === undefined || request.argv.length === 0) throw new Error("a job needs argv (the command) or a full molq spec");
  return {
    execution: {
      env: request.env ?? {},
      ...(request.cwd !== undefined && { cwd: request.cwd }),
      units: [{ id: "main", command: { kind: "argv", argv: request.argv } }],
    },
    resources: {
      nodes: 1,
      tasks: 1,
      cpus_per_task: request.cpus ?? 4,
      memory_bytes: String(Math.round((request.memory_gib ?? 16) * 1024 ** 3)),
      time_limit_seconds: request.time_limit_seconds ?? 3600,
      ...(request.gpus !== undefined && request.gpus > 0 && { accelerators: [{ kind: "gpu", quantity: request.gpus, scope: "per_node" }] }),
    },
    ...(request.name !== undefined && { scheduling: { name: request.name } }),
  };
}
