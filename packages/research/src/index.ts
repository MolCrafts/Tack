/**
 * `tack-research`: plain molab tools over the node `molab serve` opened.
 *
 * Reading the workspace, previewing and starting compute, and writing
 * knowledge documents; and the `{{molab_active_notes}}` prompt variable, the
 * served scope's Notes in force, for a persona that writes it. Every
 * execution a session starts belongs to that session (`session/`), and the
 * Research canvas reads the scope through {@link RESEARCH_API}. Everything
 * else is DeepSeek Harness's: the session is the decision log, workers are
 * its subagent tools, the person is asked through its ask-user tool, and waiting on compute is a reminder its schedule service
 * delivers back to the session.
 */
import { mountMolab, type WebBinding } from "./dsh/web.js";
import { parseConfig } from "./config.js";
import { ACTIVE_NOTES_VARIABLE, activeNotes } from "./active-notes.js";
import { type AssembleContext, type PromptAssembly, promptVariable, toDshTool } from "./dsh/adapter.js";
import { MolabClient } from "./molab/client.js";
import { molabDeleteKnowledge, molabWriteKnowledge } from "./tools/knowledge-tools.js";
import { molabCancelExecution, molabCreateExperiment, molabCreateRun, molabDryRun, molabStartExecution } from "./tools/molab-tools.js";
import { molabContext, molabReadKnowledge, molabReadOutputs, molabTargets, molabExecutionStatus } from "./tools/read-tools.js";
import type { ResearchDeps, ToolSpec } from "./tools/types.js";
import { bindSessions, type SessionContext } from "./session/api.js";

export { RESEARCH_API, researchRequest, locatorOf, domainSpec } from "./session/api.js";
export { KEPT, keyOf, SessionExecutions, startedExecution, type SessionExecution } from "./session/executions.js";
export { TERMINAL } from "./session/statuses.js";

export const name = "tack-research";
export const inject = ["tools", "storageDomain"];

/** The parts of the plugin context `tack-research` uses. */
interface ResearchContext extends SessionContext {
  inject: SessionContext["inject"] & WebBinding;
  tools: { register(definition: unknown): () => void };
  on(
    event: "system-prompt/assemble",
    listener: (assembly: PromptAssembly, context: AssembleContext, next: () => Promise<PromptAssembly>) => Promise<PromptAssembly>,
  ): () => void;
  on(event: "tools/post-execute", listener: Parameters<SessionContext["on"]>[1]): unknown;
}

/** Every research tool, in the order a session meets them. */
export function researchTools(deps: ResearchDeps): ToolSpec<never>[] {
  return [
    molabContext(deps),
    molabReadKnowledge(deps),
    molabTargets(deps),
    molabExecutionStatus(deps),
    molabDryRun(deps),
    molabCreateExperiment(deps),
    molabCreateRun(deps),
    molabStartExecution(deps),
    molabCancelExecution(deps),
    molabReadOutputs(deps),
    molabWriteKnowledge(deps),
    molabDeleteKnowledge(deps),
  ] as ToolSpec<never>[];
}

export async function apply(ctx: ResearchContext, rawConfig: unknown): Promise<void> {
  const config = parseConfig(rawConfig);
  const token = process.env[config.molab.tokenEnv];
  const options = { url: config.molab.url, ...(token && { token }) };
  const molab = new MolabClient(options);
  ctx.inject(["webServer", "connection"], (web) => mountMolab(web, options));
  ctx.on("system-prompt/assemble", promptVariable(ACTIVE_NOTES_VARIABLE, (signal) => activeNotes(molab, signal)));
  ctx.effect(() => {
    const disposers: (() => void)[] = [];
    const disposeAll = () => {
      for (const dispose of disposers.toReversed()) dispose();
    };
    try {
      for (const spec of researchTools({ config, molab })) disposers.push(ctx.tools.register(toDshTool(spec)));
    } catch (error) {
      // A rejected registration leaves none of the tools behind.
      disposeAll();
      throw error;
    }
    return disposeAll;
  }, "tack-research: tools");
  await bindSessions(ctx, molab, config.pollMs);
}
