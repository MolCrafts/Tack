/**
 * How the bot has something read: DSH's own delegation (`ctx.subagents`), to
 * the subagent ../cordis.patch.yml declares. DSH starts, shows and closes the
 * reader, as a child of the task's session.
 */
import { randomUUID } from "node:crypto";
import { AGENT_ORDER, type AgentOrder, agentOf } from "@tack/devkit";
import type { Reading, ReadSpec } from "./reading.js";

/** Rein's name on `ctx.subagents`. */
export const PROVIDER = "rein";

interface Subagents {
  list(): string[];
  startActivation(spec: { provider: string; label: string; delivery: "caller"; signal: AbortSignal; request: Record<string, unknown> }): Promise<{
    result: Promise<{ output: readonly { type: string; text?: string }[]; stopReason: string; structured?: unknown; diagnostic?: string }>;
    dispose(): Promise<void>;
  }>;
}
export interface DelegateHost {
  get(service: string): unknown;
  on(event: string, listener: (label: string) => AgentOrder | undefined): unknown;
}

export function delegate(host: DelegateHost): (session: string, spec: ReadSpec) => Promise<Reading> {
  const orders = new Map<string, AgentOrder>();
  host.on(AGENT_ORDER, (label) => {
    const order = orders.get(label);
    orders.delete(label);
    return order;
  });
  return async (session, { cwd, label: title, prompt, schema, effort, signal, onEvent }) => {
    const subagents = host.get("subagents") as Subagents | undefined;
    if (subagents?.list().includes(PROVIDER) !== true) throw new Error(`the subagent "${PROVIDER}" is not mounted here (the row subagent-rein)`);
    const parent = await agentOf((service) => host.get(service), session);
    const label = `${title} ${randomUUID().slice(0, 8)}`;
    orders.set(label, { effort, readOnly: true, heard: onEvent });
    const activation = await subagents
      .startActivation({
        provider: PROVIDER,
        label,
        delivery: "caller",
        signal,
        request: { parent, cwd, prompt: [{ type: "text", text: prompt }], ...(schema !== undefined && { outputSchema: schema }) },
      })
      .catch((error: unknown) => {
        orders.delete(label);
        throw error;
      });
    // An order nobody took leaves a reader that may write.
    const held = !orders.delete(label);
    // Once it runs, DSH leaves ending it to whoever started it.
    const cancel = () => void activation.dispose().catch(() => undefined);
    signal.addEventListener("abort", cancel, { once: true });
    if (signal.aborted) cancel();
    try {
      if (!held) throw new Error("the reader was not held to reading only, so it is not used");
      const { output, structured, stopReason, diagnostic } = await activation.result;
      signal.throwIfAborted();
      if (stopReason !== "completed") throw new Error(diagnostic ?? `the reader ended with ${stopReason}`);
      const answer = output.flatMap(({ type, text }) => (type === "text" && text ? [text] : [])).join("\n\n").trim();
      if (schema === undefined ? answer === "" : structured === undefined) throw new Error("the reader gave no answer");
      return { answer, ...(structured !== undefined && { structured }) };
    } finally {
      signal.removeEventListener("abort", cancel);
      await activation.dispose().catch(() => undefined);
    }
  };
}
