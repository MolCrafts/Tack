/**
 * Deliver a TaskFoundry blind-completion notification into the session that
 * started the attempt, the way DSH's scheduler delivers a reminder: resolve the session's agent, queue the text as a
 * follow-up user message, and wait for the session log to record it.
 */
import { createUserMessage } from "@deepseek-ai/dsh-llm";
import type { Waker } from "../alarm.js";

interface AgentLike {
  readonly session: unknown;
  followup(message: unknown): void;
}
interface SessionController {
  resolveAgent(sessionId: string): Promise<{ agent: AgentLike } | { error: unknown }>;
}
interface Sessions {
  flush(session: unknown): Promise<boolean>;
}

export function dshWaker(get: (name: string) => unknown): Waker {
  return async (sessionId, text) => {
    const controller = get("sessionController") as SessionController | undefined;
    const sessions = get("sessions") as Sessions | undefined;
    if (controller === undefined || sessions === undefined) throw new Error("this host cannot wake sessions");
    const resolved = await controller.resolveAgent(sessionId);
    if ("error" in resolved) throw new Error(`cannot resume session ${sessionId}: ${String(resolved.error)}`);
    // Delivered the way DSH's scheduler delivers a reminder (dsh-schedule: source kind "schedule").
    resolved.agent.followup(createUserMessage({ content: [{ type: "text", text }], source: { kind: "schedule" } } as never) as never);
    if (!(await sessions.flush(resolved.agent.session))) throw new Error("the session log did not acknowledge the notification");
  };
}
