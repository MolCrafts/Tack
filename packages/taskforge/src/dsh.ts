/**
 * `tack-taskforge` in tack web (docs/specs/normalization.md, phase 3): runs
 * the batches (./web/service.ts), binds each item to a DSH session, sends
 * taskforge's compute through the host's `@tack/compute`, and serves
 * `/api/tack/taskforge` for the Taskforge tab and `tack taskforge`.
 * The flow itself runs on Tack's harness as before (./index.ts).
 */
import { homedir } from "node:os";
import { join } from "node:path";
import { openSession } from "@tack/devkit";
import type { ComputePort } from "./shared/molq.js";
import { useCompute } from "./shared/molq.js";
import { taskforgeRequest, TASKFORGE_API } from "./web/api.js";
import { type Jobs, TaskforgeHost } from "./web/service.js";

export const name = "tack-taskforge";

interface Context {
  get(name: string): unknown;
  effect(execute: () => (() => unknown) | Promise<() => unknown>, label?: string): unknown;
  inject(names: ["tackCompute"], callback: (ctx: Context & { tackCompute: ComputePort }) => void): unknown;
  inject(names: ["connection"], callback: (ctx: Context & { connection: { fetch: { register(route: { path: string; methods: ("GET" | "POST")[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } } }) => void): unknown;
  logger: { warn(message: string): void; info(message: string): void };
}

export function apply(ctx: Context, options: { resumeOnStart: boolean }): void {
  const home = process.env.TACK_HOME?.trim() || join(homedir(), ".tack");
  const controller = () => ctx.get("sessionController") as { resolveAgent(id: string): Promise<{ agent: unknown } | { error: unknown }> } | undefined;
  const host = new TaskforgeHost({
    registry: join(home, "taskforge", "batches.json"),
    jobs: () => ctx.get("jobs") as Jobs | undefined,
    exists: async (sessionId) => {
      const found = await controller()?.resolveAgent(sessionId).catch(() => undefined);
      return found !== undefined && "agent" in found;
    },
    open: async (workspace, title) => (controller() === undefined ? undefined : (await openSession((service) => ctx.get(service), workspace, title)).sessionId),
    logger: ctx.logger,
  });
  // Batches run once the host's compute service is up: every taskforge job goes through it.
  ctx.inject(["tackCompute"], (c) => {
    c.effect(() => {
      const release = useCompute(c.tackCompute, async (owner) => host.sessionOfTask(owner.task, owner.harnessSessionId));
      void host.start(options.resumeOnStart).catch((error: unknown) => ctx.logger.warn(`tack-taskforge: resume failed: ${String(error)}`));
      return async () => {
        await host.stopAll();
        release();
      };
    }, "tack-taskforge: batches");
  });
  ctx.inject(["connection"], (c) => {
    c.effect(() => c.connection.fetch.register({ path: TASKFORGE_API, methods: ["GET", "POST"], requestBody: "buffered", fetch: (request) => taskforgeRequest(host, request) }), "tack-taskforge: API");
  });
}

export { TaskforgeHost, readManifest } from "./web/service.js";
export { TASKFORGE_API, taskforgeRequest } from "./web/api.js";
