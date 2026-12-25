/**
 * `tack-compute`: Tack's side of compute (docs/guide/compute.md). Every job is
 * submitted with molq, to a cluster named in `$TACK_HOME/compute.json`. This
 * long-lived host keeps the one `molq serve` everybody submits through
 * (./serve.ts), and the ledger (DSH storage domain `compute`) of the jobs
 * Tack's own plugins submit, each carried in its session as a DSH job.
 */
import { agentOf, sessionCwd, sessionExists } from "@tack/devkit";
import { z } from "zod";
import { loadConfig } from "./config.js";
import type { ComputeJob, KvTable } from "./ledger.js";
import { Molq } from "./molq.js";
import { MolqServe, servedMolq } from "./serve.js";
import { ComputeService, type Jobs } from "./service.js";
import { computeTools } from "./tools.js";
import { COMPUTE_API, computeRequest } from "./web.js";

export const name = "tack-compute";
export const inject = ["storageDomain"];

export { loadConfig, configPath, type ComputeConfig } from "./config.js";
export { type MolqClient, molqClient, MolqServe, servicePath } from "./serve.js";
export { ComputeService, describe, KEPT, runDir } from "./service.js";
export { Molq, parseReply } from "./molq.js";
export { buildSpec, clusterOf } from "./spec.js";
export { MemoryTable, stateOf, type ComputeJob } from "./ledger.js";
export { COMPUTE_API } from "./web.js";
export { type SubmitRequest } from "./service.js";

/** The service other plugins in this host submit through: `ctx.get("tackCompute")`. */
export const COMPUTE_SERVICE = "tackCompute";

interface Domain {
  table(name: string): unknown;
  close(): Promise<void>;
}

interface Context {
  storageDomain: { open(spec: unknown): Promise<Domain> };
  get(name: string): unknown;
  provide(name: string, value: unknown): void;
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject<K extends "tools" | "connection">(names: K[], callback: (ctx: Context & Services) => void): unknown;
  logger: { warn(message: string): void; info(message: string): void };
}

interface Services {
  tools: { register(tool: unknown): () => void };
  connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } };
}

/** The storage-domain spec (what `defineDomain` would return; built here without importing DSH). */
export function domainSpec(): unknown {
  return {
    name: "compute",
    version: 1,
    layout: "single",
    invalidRecords: "backup-and-skip",
    global: { schema: z.looseObject({}), initial: {} },
    tables: { jobs: { valueSchema: z.looseObject({}) } },
  };
}

export async function apply(ctx: Context, rawConfig: unknown): Promise<void> {
  const config = () => loadConfig(rawConfig);
  const domain = await ctx.storageDomain.open(domainSpec());
  const service = new ComputeService({
    config,
    molq: new Molq(config, servedMolq),
    table: domain.table("jobs") as KvTable<ComputeJob>,
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    ensureSession: (sessionId) => sessionExists((service) => ctx.get(service), sessionId),
    workspace: async (sessionId) => sessionCwd((service) => ctx.get(service), await agentOf((service) => ctx.get(service), sessionId)),
    logger: ctx.logger,
  });
  const serve = new MolqServe({ config, logger: ctx.logger });
  ctx.effect(() => {
    void serve.start().then(() => service.start()).catch((error: unknown) => ctx.logger.warn(`tack-compute: start failed: ${String(error)}`));
    return async () => {
      service.stop();
      serve.stop();
      await domain.close();
    };
  }, "tack-compute: watcher");
  ctx.provide(COMPUTE_SERVICE, service);
  ctx.inject(["tools"], (c) => {
    for (const tool of computeTools(service, config)) c.effect(() => c.tools.register(tool), `tack-compute: tool ${(tool as { name?: string }).name ?? ""}`);
  });
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: COMPUTE_API, methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => computeRequest(service, request) }), "tack-compute: API");
  });
}
