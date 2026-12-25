/**
 * `tack-compute`: Tack's one route to compute (docs/specs/normalization.md).
 *
 * Every job goes through molq to the one registered cluster named in
 * `$TACK_HOME/compute.json`, into one ledger (DSH storage domain `compute`)
 * in this long-lived host, and belongs to a session. It is carried in that
 * session as a DSH job. Agents submit with the compute_* tools; terminals and
 * shell-only workers with `tack compute` against `/api/tack/compute`; the
 * browser reads the same ledger.
 */
import { sessionExists } from "@tack/devkit";
import { z } from "zod";
import { loadConfig } from "./config.js";
import type { ComputeJob, KvTable } from "./ledger.js";
import { Molq } from "./molq.js";
import { ComputeService, type Jobs } from "./service.js";
import { computeTools } from "./tools.js";
import { COMPUTE_API, computeRequest } from "./web.js";

export const name = "tack-compute";
export const inject = ["storageDomain"];

export { loadConfig, configPath, type ComputeConfig } from "./config.js";
export { ComputeService, describe, runDir } from "./service.js";
export { Molq, parseReply } from "./molq.js";
export { buildSpec, clusterOf } from "./spec.js";
export { foreground, portableEnv, runForeground, type ForegroundResult } from "./foreground.js";
export { MemoryTable, stateOf, type ComputeJob } from "./ledger.js";
export { COMPUTE_API } from "./web.js";
export { type SubmitRequest } from "./service.js";

/** The service other plugins in this host submit through: `ctx.get("tackCompute")`. */
export const COMPUTE_SERVICE = "tackCompute";

interface Domain {
  global: { get(): { layout?: unknown }; set(value: { layout?: unknown }): Promise<void> };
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
    // A file per job: a change of one job writes that job, not the whole ledger. Records of the
    // single file this was (compute.json) are taken over by DSH the first time; the file stays.
    layout: "per-record",
    invalidRecords: "backup-and-skip",
    global: { schema: z.looseObject({}), initial: {} },
    tables: { jobs: { valueSchema: z.looseObject({}) } },
  };
}

/** Open the ledger. */
export async function openLedger(storage: Context["storageDomain"]): Promise<Domain> {
  const domain = await storage.open(domainSpec());
  // DSH takes the old single file over whenever the per-job tree is empty; this mark keeps the tree from
  // ever being empty again, or a ledger whose jobs were all deleted would have the old ones back.
  if (domain.global.get().layout !== "per-record") await domain.global.set({ layout: "per-record" });
  return domain;
}

export async function apply(ctx: Context, rawConfig: unknown): Promise<void> {
  const config = () => loadConfig(rawConfig);
  const domain = await openLedger(ctx.storageDomain);
  const service = new ComputeService({
    config,
    molq: new Molq(config),
    table: domain.table("jobs") as KvTable<ComputeJob>,
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    ensureSession: (sessionId) => sessionExists((service) => ctx.get(service), sessionId),
    logger: ctx.logger,
  });
  ctx.effect(() => {
    void service.start().catch((error: unknown) => ctx.logger.warn(`tack-compute: start failed: ${String(error)}`));
    return async () => {
      service.stop();
      await domain.close();
    };
  }, "tack-compute: watcher");
  ctx.provide(COMPUTE_SERVICE, service);
  ctx.inject(["tools"], (c) => {
    for (const tool of computeTools(service)) c.effect(() => c.tools.register(tool), `tack-compute: tool ${(tool as { name?: string }).name ?? ""}`);
  });
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: COMPUTE_API, methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => computeRequest(service, (name) => ctx.get(name), request) }), "tack-compute: API");
  });
}
