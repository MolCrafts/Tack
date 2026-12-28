/**
 * `@tack/taskforge`: one Tack plugin in three parts (docs/specs/taskforge.md).
 *
 *   author — the flow's stage tools Stage01–03 and 06–08 with the live inquiry
 *            (flow/), computations, images, decisions, instructions, the answerer role
 *   solve  — the Stage04 execution service: blind and calibration rounds as jobs running official agent CLIs
 *   grade  — Stage04 records and routing (taskforge_blind), verifier jobs, verdicts, ATIF
 *
 * It is a cordis plugin using the Tack host's services: `tools`, `instructions`,
 * `roles` and `harness` (headless launches, notices to live sessions). Compute
 * goes only through molq; the platform behind it is configuration.
 *
 * @module @tack/taskforge
 */
import type { HarnessService, RoleSpec, ToolDefinition } from "@tack/harness";
import { loadConfig, type TaskforgeConfig } from "./shared/config.js";
import { ANSWERER_ROLE, authorInstructions } from "./author/instructions.js";
import { authorTools, gradeTools, solveTools } from "./author/tools.js";
import { authoringTools, gradingTools } from "./flow/tools.js";
import { startWatcher } from "./watch.js";

export const name = "taskforge";

export interface PluginConfig {
  /** Activate the batch host in a web profile, leaving harness tools to worker contexts. */
  web?: boolean;
  /** Which parts to load (default: all). */
  parts?: { author?: boolean; solve?: boolean; grade?: boolean };
  /** Run the job watcher in this host (default true). Batches in tack web share one of their host's (./web/service.ts). */
  watch?: boolean;
  /** Inline configuration instead of the config file. */
  settings?: Record<string, unknown>;
  /** web: on start, carry on with the batches that were running when Tack stopped (default false: they stay stopped until run again). */
  resumeOnStart?: boolean;
}

interface TaskforgeContext {
  tools: { register(tool: ToolDefinition): () => void };
  instructions: { add(text: string): () => void };
  roles: { add(role: RoleSpec): () => void };
  harness: Pick<HarnessService, "headless" | "notify">;
  effect(execute: () => () => void, label?: string): unknown;
}

// The client module loader discovers only package-root rows. Keep the
// existing /dsh adapter and the harness plugin behind that one entry point.
type WebHost = Parameters<typeof import("./dsh.js").apply>[0];
export async function apply(ctx: WebHost & { inject(names: string[], ready: (services: TaskforgeContext) => void): unknown }, raw: PluginConfig = {}): Promise<void> {
  if (raw.web) {
    if (raw.resumeOnStart !== undefined && typeof raw.resumeOnStart !== "boolean") throw new Error("tack-taskforge: resumeOnStart must be a boolean");
    const web = await import("./dsh.js");
    web.apply(ctx, { resumeOnStart: raw.resumeOnStart === true });
    return;
  }
  ctx.inject(["tools", "instructions", "roles", "harness"], (services) => registerTools(services, raw));
}

function registerTools(ctx: TaskforgeContext, raw: PluginConfig): void {
  const config: TaskforgeConfig = loadConfig(raw.settings);
  const parts = { author: true, solve: true, grade: true, ...raw.parts };
  const tools: ToolDefinition[] = [];
  if (parts.author) {
    tools.push(...authoringTools(), ...authorTools(config));
    ctx.instructions.add(authorInstructions());
    ctx.roles.add(ANSWERER_ROLE);
  }
  const headless = ctx.harness.headless.bind(ctx.harness);
  if (parts.solve) tools.push(...solveTools(config, headless));
  if (parts.grade) tools.push(...gradingTools(), ...gradeTools(config));
  // The configuration file is re-read before every call, so a corrected setting
  // (e.g. a solver CLI path) applies without restarting the host.
  for (const tool of tools) {
    ctx.tools.register({
      ...tool,
      execute: (args: never, context: Parameters<ToolDefinition["execute"]>[1]) => {
        Object.assign(config, loadConfig(raw.settings));
        return tool.execute(args, context);
      },
    });
  }
  if (raw.watch !== false && (parts.solve || parts.grade || parts.author)) {
    ctx.effect(() => startWatcher(() => config, (sessionId, text) => ctx.harness.notify(sessionId, text), headless, (message) => console.error(`[taskforge] watcher: ${message}`)), "taskforge: job watcher");
  }
}

export { loadConfig, parseConfig, type TaskforgeConfig } from "./shared/config.js";
export { finalDelivery, openDecisions, taskStatus } from "./author/tools.js";
export { intakePrepare } from "./flow/intake.js";
export { stagePackageDigest } from "./flow/digest.js";
export { roundPackage } from "./solve/index.js";
export { watchOnce } from "./watch.js";
export { exportTaskAtif } from "./grade/index.js";
