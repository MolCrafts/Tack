/**
 * A molq job spec from the few fields a caller names: argv, image, mounts,
 * env and resources. A caller with a full spec passes it through unchanged.
 */
import type { ComputeConfig } from "./config.js";

export interface Cluster {
  name: string;
  /** Its jobs run in container images (an external scheduler such as Lavas); else on the machine itself. */
  container: boolean;
}

/** The cluster a job names, else the default one. */
export function clusterOf(config: ComputeConfig, name: string | undefined): Cluster {
  const chosen = name ?? config.cluster;
  if (chosen === undefined) throw new Error(`no cluster: run \`tack compute register\` (it writes cluster into ${config.path})`);
  const known = config.clusters[chosen];
  if (known === undefined && chosen !== config.cluster) throw new Error(`no cluster ${chosen} in ${config.path}; registered: ${[...new Set([config.cluster, ...Object.keys(config.clusters)])].filter(Boolean).join(", ") || "none"}`);
  return { name: chosen, container: known === undefined || known.scheduler === "external" };
}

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
  /** Where the command starts, on a cluster that runs jobs on the machine itself. */
  cwd?: string;
}

export function buildSpec(request: JobRequest, defaultImage: string | undefined, cluster: Cluster = { name: "", container: true }): Record<string, unknown> {
  if (request.spec !== undefined) return request.spec;
  if (request.argv === undefined || request.argv.length === 0) throw new Error("a job needs argv (the command) or a full molq spec");
  const units = [{ id: "main", command: { kind: "argv", argv: request.argv } }];
  if (!cluster.container) {
    if (request.image !== undefined || (request.mounts ?? []).length > 0) throw new Error(`${cluster.name} runs jobs on the machine itself: no image and no mounts`);
    return { execution: { env: request.env ?? {}, ...(request.cwd !== undefined && { cwd: request.cwd }), units }, ...demands(request) };
  }
  if (request.cwd !== undefined) throw new Error(`a job in a container starts in its own run directory: ${cluster.name} takes no cwd`);
  const image = request.image ?? defaultImage;
  if (image === undefined) throw new Error("no image: pass one, or set defaultImage in compute.json");
  return {
    execution: {
      container: {
        image,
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
