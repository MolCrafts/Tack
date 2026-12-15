/**
 * `attach`: lets a coding agent drive the Sessions a DSH web host shows,
 * without the browser. Starting a task, plan mode, follow-ups and stopping use
 * DSH's own Session commands; questions, plan reviews and tool approvals of
 * Sessions routed to the agent are held for `attach.answerAgentInteraction`,
 * and every other Session keeps the browser as its answerer.
 *
 * The plugin needs only DSH's own services, so any DSH distribution that
 * mounts the web host (Tack, WiSE, ...) can load it by inserting this row.
 */
import type { Context } from "@deepseek-ai/cordis";
import { AttachInteractions } from "./interactions.js";
import { AttachRemote } from "./remote.js";
import { AttachService, type AttachContext } from "./service.js";

export const name = "attach";
export const inject = ["sessionController", "sessionQuery", "workspaceRegistry", "agentPresets", "agents"];

export function apply(ctx: Context): void {
  const remote = new AttachRemote(ctx);
  const service = new AttachService(ctx as unknown as AttachContext, new AttachInteractions(ctx as never));
  ctx.effect(() => remote.install(service), "attach: Remote methods");
}
