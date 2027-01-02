/**
 * `@tack/claude`: Claude Code as a DSH subagent provider, over the Claude Agent SDK.
 *
 * It registers provider `claude-code` on `ctx.subagents`, so DSH's own
 * `subagent_claude_code` tool, its job list and its UI run Claude Code through
 * it. DSH's own provider takes neither an output schema nor what `AGENT_ORDER`
 * asks (model, effort, the conversation to go on in) and tells nothing of the
 * work while it runs; `@tack/subagents` turns it off and mounts this one.
 *
 * @module @tack/claude
 */
import type { Context } from "@deepseek-ai/cordis";
import { assertUsableCwd, NO_START_CAPABILITIES, type ResolvedSubagentStartRequest, type SubagentProvider, type SubagentRun } from "@deepseek-ai/dsh-subagent";
import { AGENT_ORDER, type AgentOrder } from "@tack/devkit";
import { z } from "zod";
import { startClaudeRun } from "./run.js";

export const name = "tack-claude";
export const inject = ["subagents", "subprocess"];

const ConfigSchema = z
  .object({
    /** Provider name on `ctx.subagents`. */
    providerName: z.string().min(1).default("claude-code"),
    /** Omitted, Claude Code's own settings choose the model. */
    model: z.string().min(1).optional(),
    effort: z.enum(["low", "medium", "high", "xhigh", "max"]).optional(),
    /** Nobody answers a prompt here. `auto`: Claude Code's own classifier decides each request; what it would ask a person is denied. */
    permissionMode: z.enum(["dontAsk", "acceptEdits", "auto", "plan"]).default("auto"),
    /** Entries layered over the subprocess service's scrubbed environment. */
    env: z.record(z.string(), z.string()).default({}),
    /** Grace in milliseconds between termination signals at teardown. */
    disposeGraceMs: z.number().positive().max(60_000).default(3000),
  })
  .strict();

export type Config = z.infer<typeof ConfigSchema>;

/** Validate a row config; the error names every bad field. */
export function parseConfig(raw: unknown): Config {
  const parsed = ConfigSchema.safeParse(raw ?? {});
  if (!parsed.success) throw new Error(`tack-claude: invalid config: ${z.prettifyError(parsed.error)}`);
  return parsed.data;
}

class ClaudeProvider implements SubagentProvider {
  readonly capabilities = { ...NO_START_CAPABILITIES, outputSchema: true };
  readonly inheritsParentContext = false;
  constructor(
    readonly name: string,
    private readonly ctx: Context,
    private readonly config: Config,
  ) {}

  async start(request: ResolvedSubagentStartRequest): Promise<SubagentRun> {
    const order = request.label === undefined ? undefined : (this.ctx as unknown as { bail(event: string, label: string): AgentOrder | undefined }).bail(AGENT_ORDER, request.label);
    const { permissionMode, disposeGraceMs, env } = this.config;
    const model = order?.model ?? this.config.model;
    const effort = order?.effort ?? this.config.effort;
    return startClaudeRun(request, {
      cwd: assertUsableCwd("claude-code", "child cwd", order?.cwd ?? request.cwd),
      ...(model !== undefined && { model }),
      ...(effort !== undefined && { effort }),
      permissionMode,
      disposeGraceMs,
      // The session the work belongs to: shell-only workers name it to Tack commands.
      env: { ...env, TACK_SESSION_ID: String(request.parent.session.id) },
      ...(order !== undefined && { order }),
      spawn: (spec) => this.ctx.subprocess.spawn(spec),
      warn: (message) => this.ctx.logger.warn(`claude-code "${this.name}": ${message}`),
    });
  }
}

export function apply(ctx: Context, rawConfig: unknown): void {
  const config = parseConfig(rawConfig);
  ctx.subagents.registerProvider(new ClaudeProvider(config.providerName, ctx, config));
}
