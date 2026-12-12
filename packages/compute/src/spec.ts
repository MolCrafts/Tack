/**
 * A molq job spec from the few fields a caller names: argv, image, mounts,
 * env and resources. A caller with a full spec passes it through unchanged.
 */
export interface JobRequest {
  argv?: string[];
  spec?: Record<string, unknown>;
  image?: string;
  /** Read-only mounts; sources must lie under the cluster's shared roots. */
  mounts?: { source: string; target: string; read_only?: boolean }[];
  env?: Record<string, string>;
  gpus?: number;
  cpus?: number;
  memory_gib?: number;
  time_limit_seconds?: number;
  name?: string;
}

export function buildSpec(request: JobRequest, defaultImage: string | undefined): Record<string, unknown> {
  if (request.spec !== undefined) return request.spec;
  if (request.argv === undefined || request.argv.length === 0) throw new Error("a job needs argv (the command) or a full molq spec");
  const image = request.image ?? defaultImage;
  if (image === undefined) throw new Error("no image: pass one, or set defaultImage in compute.json");
  return {
    execution: {
      container: {
        image,
        mounts: (request.mounts ?? []).map((mount) => ({ source: mount.source, target: mount.target, read_only: mount.read_only ?? true })),
        env: request.env ?? {},
      },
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
