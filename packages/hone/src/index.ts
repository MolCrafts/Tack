/**
 * `tack-hone`: single-component iterative performance optimization plugin.
 * Exposes `hone_run`, `hone_submit`, and `hone_board` DSH tools and mounts
 * `/api/tack/hone` for the Hone right-sidebar panel and `tack hone` CLI.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { sessionCwd } from "@tack/devkit";
import { createHoneStore, honePath } from "./store.js";
import { type HoneConfig, parseHoneConfig } from "./types.js";
import { type HoneWebContext, mountHoneWeb } from "./web.js";

export const name = "tack-hone";
export const inject = ["tools"];
export { createHoneStore, geomean, honePath, recomputeFrontier, type HoneStore } from "./store.js";
export { HONE_API, honeRequest, mountHoneWeb, type HoneWebContext, type HoneWebDeps } from "./web.js";
export { runExternalVerifier, type VerifierVerdict } from "./verifier.js";
export * from "./types.js";

type Context = HoneWebContext & {
  tools: { register(definition: unknown): () => void };
  get(service: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  logger: { warn(message: string): void; info(message: string): void };
};

export function apply(ctx: Context, row: Partial<HoneConfig> = {}): void {
  const config = parseHoneConfig(row);
  const get = (service: string) => ctx.get(service);
  const warn = (message: string): void => ctx.logger.warn(`tack-hone: ${message}`);
  const store = createHoneStore(config.persist ? honePath() : undefined, warn);

  const startTool = defineTool({
    name: "hone_run",
    description:
      "Start a Hone single-component performance optimization run with a locked external verifier, shared message board, and geometric-mean speedup frontier.",
    parameters: {
      target: { type: "string", description: "Target component to optimize (e.g. md/engine, potential/lj-cuda)." },
      goal: { type: "string", description: "Optimization objective and constraints." },
      oracle: { type: "string", description: "Reference oracle name (e.g. OpenMM, LAMMPS)." },
      agents: { type: "integer", description: "Maximum parallel exploring agents (default 8)." },
      verifier_command: { type: "string", description: "Immutable external verifier command printing JSON verdict." },
      baseline_score: { type: "number", description: "Initial baseline speedup ratio (default 1.0)." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (
      args: { target: string; goal?: string; oracle?: string; agents?: number; verifier_command?: string; baseline_score?: number },
      exec: { agent: Agent },
    ) => {
      const run = store.create({
        target: args.target,
        goal: args.goal,
        oracle: args.oracle,
        agents: args.agents,
        verifierCommand: args.verifier_command,
        baselineScore: args.baseline_score,
        sessionId: String(exec.agent.session.id),
        cwd: sessionCwd(get, exec.agent),
        provider: config.provider,
      });
      return { runId: run.id, text: `Started Hone run ${run.id} targeting ${run.target}. Follow progress in the Hone panel.` };
    },
  } as never);

  const boardTool = defineTool({
    name: "hone_board",
    description: "Post a finding, bottleneck, or dead-end to a Hone run's shared agent message board.",
    parameters: {
      run: { type: "string", description: "Hone run ID." },
      kind: { type: "string", enum: ["breakthrough", "dead_end", "bottleneck", "combined"], description: "Entry kind." },
      text: { type: "string", description: "Concise finding for other parallel agents." },
      agent: { type: "string", description: "Posting agent identifier." },
      version: { type: "string", description: "Optional associated version ID (e.g. v7)." },
    },
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (args: { run: string; kind: "breakthrough" | "dead_end" | "bottleneck" | "combined"; text: string; agent?: string; version?: string }) => {
      const updated = store.post(args.run, { kind: args.kind, text: args.text, agent: args.agent ?? "agent", version: args.version });
      return { runId: updated.id, posts: updated.board.length, text: `Posted to Hone board of ${updated.id} (${updated.board.length} entries).` };
    },
  } as never);

  ctx.effect(() => ctx.tools.register(startTool), "tack-hone: hone_run tool");
  ctx.effect(() => ctx.tools.register(boardTool), "tack-hone: hone_board tool");
  mountHoneWeb(ctx, { store, provider: config.provider, get });
}
