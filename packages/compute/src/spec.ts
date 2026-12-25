/**
 * A molq job spec from the few fields a caller names: argv, image, mounts,
 * env and resources. A caller with a full spec passes it through unchanged.
 */
export interface JobRequest {
  argv?: string[];
  spec?: Record<string, unknown>;
  /** The container image the job runs in (repo@sha256:...); without one it runs on the machine itself. */
  image?: string;
  /** Read-only mounts of a job with an image; sources must be on storage the cluster shares. */
  mounts?: { source: string; target: string; read_only?: boolean }[];
  env?: Record<string, string>;
  gpus?: number;
  cpus?: number;
  memory_gib?: number;
  time_limit_seconds?: number;
  name?: string;
  /** Where the command starts, for a job without an image. */
  cwd?: string;
}

export function buildSpec(request: JobRequest): Record<string, unknown> {
  if (request.spec !== undefined) return request.spec;
  if (request.argv === undefined || request.argv.length === 0) throw new Error("a job needs argv (the command) or a full molq spec");
  const units = [{ id: "main", command: { kind: "argv", argv: request.argv } }];
  if (request.image === undefined) {
    if ((request.mounts ?? []).length > 0) throw new Error("mounts need an image: a job without one runs on the machine itself");
    return { execution: { env: request.env ?? {}, ...(request.cwd !== undefined && { cwd: request.cwd }), units }, ...demands(request) };
  }
  if (request.cwd !== undefined) throw new Error("a job in an image starts in its own run directory: it takes no cwd");
  return {
    execution: {
      container: {
        image: request.image,
        mounts: (request.mounts ?? []).map((mount) => ({ source: mount.source, target: mount.target, read_only: mount.read_only ?? true })),
        env: request.env ?? {},
      },
      units,
    },
    ...demands(request),
  };
}

function demands(request: JobRequest) {
  return {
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
