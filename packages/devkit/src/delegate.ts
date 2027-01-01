/**
 * One agent asked through DSH's own delegation (`ctx.subagents`). DSH starts,
 * shows and closes it, as a child of the session it works for.
 */
import { randomUUID } from "node:crypto";
import { AGENT_ORDER, type AgentOrder } from "./agent-order.js";
import { agentOf } from "./sessions.js";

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

export interface DelegateSpec {
  /** Its name on `ctx.subagents`. */
  provider: string;
  cwd: string;
  label: string;
  prompt: string;
  /** What the answer has to fit; without one it is text. */
  schema?: Record<string, unknown>;
  signal: AbortSignal;
  order: AgentOrder;
}

export interface Delegated {
  answer: string;
  structured?: unknown;
}

export function delegate(host: DelegateHost): (session: string, spec: DelegateSpec) => Promise<Delegated> {
  const orders = new Map<string, AgentOrder>();
  host.on(AGENT_ORDER, (label) => {
    const order = orders.get(label);
    orders.delete(label);
    return order;
  });
  return async (session, { provider, cwd, label: title, prompt, schema, signal, order }) => {
    const subagents = host.get("subagents") as Subagents | undefined;
    if (subagents?.list().includes(provider) !== true) throw new Error(`the subagent "${provider}" is not mounted here`);
    const parent = await agentOf((service) => host.get(service), session);
    const label = `${title} ${randomUUID().slice(0, 8)}`;
    orders.set(label, order);
    const activation = await subagents
      .startActivation({
        provider,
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
      if (!held && order.readOnly !== undefined) throw new Error("the reader was not held to reading only, so it is not used");
      const { output, structured, stopReason, diagnostic } = await activation.result;
      signal.throwIfAborted();
      if (stopReason !== "completed") throw new Error(diagnostic ?? `the agent ended with ${stopReason}`);
      const answer = output.flatMap(({ type, text }) => (type === "text" && text ? [text] : [])).join("\n\n").trim();
      if (schema === undefined ? answer === "" : structured === undefined) throw new Error("the agent gave no answer");
      return { answer, ...(structured !== undefined && { structured }) };
    } finally {
      signal.removeEventListener("abort", cancel);
      await activation.dispose().catch(() => undefined);
    }
  };
}
