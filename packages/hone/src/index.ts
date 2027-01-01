/**
 * `tack-hone`: a swarm of agents makes one component faster, judged by a locked verifier.
 * Exposes the DSH tools `hone_run` and `hone_board` and mounts
 * `/api/tack/hone` for the Hone right-sidebar panel and `tack hone` CLI.
 */
import type { Agent } from "@deepseek-ai/dsh-agent";
import { defineTool } from "@deepseek-ai/dsh-tools";
import { type DelegateHost, sessionCwd } from "@tack/devkit";
import { Runner } from "./runner.js";
import { createHoneStore, honePath } from "./store.js";
import { type HoneConfig, parseHoneConfig } from "./types.js";
import { type HoneWebContext, mountHoneWeb } from "./web.js";

export const name = "tack-hone";
export const inject = ["tools"];
export { createHoneStore, geomean, honePath, recomputeFrontier, type HoneStore } from "./store.js";
export { HONE_API, honeRequest, mountHoneWeb, type HoneWebContext, type HoneWebDeps } from "./web.js";
export { blindSpot, narrowGains, RULES } from "./general.js";
export { digestOf, lockVerifier, runVerifier, type VerifierVerdict } from "./verifier.js";
export { Runner, type StartRequest } from "./runner.js";
export { Trees } from "./trees.js";
export * from "./types.js";

type Context = HoneWebContext & {
  tools: { register(definition: unknown): () => void };
  get(service: string): unknown;
  effect(execute: () => () => void, label?: string): void;
  on: DelegateHost["on"];
  logger: { warn(message: string): void; info(message: string): void };
};

export function apply(ctx: Context, row: Partial<HoneConfig> = {}): void {
  const config = parseHoneConfig(row);
  const get = (service: string) => ctx.get(service);
  const warn = (message: string): void => ctx.logger.warn(`tack-hone: ${message}`);
  const store = createHoneStore(config.persist ? honePath() : undefined, warn);
  const runner = new Runner(ctx, store, { info: (message) => ctx.logger.info(`tack-hone: ${message}`), warn });

  const startTool = defineTool({
    name: "hone_run",
    description:
      "Make one component faster with a swarm: each round several agents try different approaches at the same time, each in its own git worktree, a locked verifier judges speed and accuracy, and the best goes on. Runs in the background; the result is a branch hone/<run>/best, nothing is merged.",
    parameters: {
      target: { type: "string", description: "Component to optimize (e.g. md/engine, potential/lj-cuda)." },
      goal: { type: "string", description: "Objective and constraints." },
      verifier_dir: { type: "string", description: "Directory with everything the verifier needs; it is copied and locked at the start." },
      verifier_command: { type: "string", description: "Shell command run in that copy; HONE_CANDIDATE_CWD is the checkout to judge. Its last line on stdout is JSON {ok, systems:[{name,ratio}], checks:[{name,marginPct,ok}]}. HONE_STAGE is quick for candidates and full for the start and the last version; full also times systems marked holdout:true, one of them with device on a second device." },
      oracle: { type: "string", description: "Reference program (e.g. OpenMM)." },
      device: { type: "string", description: "Where the verifier times." },
      agents: { type: "integer", description: "Approaches tried at the same time in a round (default 4)." },
      rounds: { type: "integer", description: "At most so many rounds (default 6)." },
      hours: { type: "number", description: "No new round after so many hours (default 24)." },
      base: { type: "string", description: "Commit or branch to begin at (default: what is checked out)." },
      one_device: { type: "string", description: "Why the verifier has no second device; without it the full judgement has to time on one." },
      notes: { type: "string", description: "How to build, test and time here, for every agent." },
    },
    required: ["target", "verifier_dir", "verifier_command"],
    output: { schema: { type: "json" }, render: (_args: unknown, value: unknown) => [{ type: "text" as const, text: (value as { text: string }).text }] },
    execute: async (
      args: { target: string; goal?: string; verifier_dir: string; verifier_command: string; oracle?: string; device?: string; agents?: number; rounds?: number; hours?: number; base?: string; one_device?: string; notes?: string },
      exec: { agent: Agent },
    ) => {
      const { verifier_dir: verifierDir, verifier_command: verifierCommand, one_device: oneDevice, ...rest } = args;
      const run = await runner.start({ ...rest, oneDevice, verifierDir, verifierCommand, sessionId: String(exec.agent.session.id), cwd: sessionCwd(get, exec.agent), provider: config.provider });
      return { runId: run.id, text: `Started Hone run ${run.id}. Follow it in the Hone panel; its best version will be on ${run.branch}.` };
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
  ctx.effect(() => () => void runner.close(), "tack-hone: end its runs");
  void runner.recover();
  mountHoneWeb(ctx, { store, runner, provider: config.provider, get });
}
