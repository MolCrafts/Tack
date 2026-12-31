/** The bot's readers as children of a task's session, over a stub of DSH's subagents. */
import { describe, expect, it } from "@rstest/core";
import { AGENT_ORDER, type AgentEvent, type AgentOrder } from "../../packages/devkit/src/index.ts";
import { delegate } from "../../packages/rein/src/delegate.ts";
import type { ReadSpec } from "../../packages/rein/src/reading.ts";

type End = { output?: string; structured?: unknown; stopReason?: string; diagnostic?: string };

/** `asks`: the provider asks what is wanted of the agent, as @tack/codex does. */
function host(end: End | "hangs" | "refuses", { providers = ["codex", "rein"], asks = true } = {}) {
  const agent = { id: "p" };
  const specs: Record<string, unknown>[] = [];
  const orders: (AgentOrder | undefined)[] = [];
  let listener!: (label: string) => AgentOrder | undefined;
  let disposed = 0;
  const services: Record<string, unknown> = {
    sessionController: { resolveAgent: async (id: string) => (id === "p" ? { agent } : { error: "missing" }) },
    subagents: {
      list: () => providers,
      startActivation: async (spec: Record<string, unknown>) => {
        specs.push(spec);
        if (end === "refuses") throw new Error("no room for another child");
        if (asks) orders.push(listener(String(spec.label)));
        orders[0]?.heard?.({ type: "command", text: "git show" });
        const ended = Promise.withResolvers<unknown>();
        if (end !== "hangs") ended.resolve({ stopReason: "completed", ...end, output: end.output === undefined ? [] : [{ type: "text", text: end.output }] });
        return { result: ended.promise, dispose: async () => (disposed++, ended.resolve({ output: [], stopReason: "aborted" })) };
      },
    },
  };
  const read = delegate({ get: (name) => services[name], on: (event, one) => void (event === AGENT_ORDER && (listener = one)) });
  const events: AgentEvent[] = [];
  const ask = (more: Partial<ReadSpec> = {}, session = "p") => read(session, { effort: "high", cwd: "/checkout", label: "answer a/b#1", prompt: "Read.", signal: new AbortController().signal, onEvent: (event) => void events.push(event), ...more });
  return { ask, specs, orders, events, agent, disposed: () => disposed, order: (label: string) => listener(label) };
}

describe("the bot's readers", () => {
  it("are Rein, started by DSH in the checkout as children of the task's session, and only read", async () => {
    const t = host({ output: "It prints hello." });
    expect(await t.ask()).toEqual({ answer: "It prints hello." });
    expect(t.specs[0]).toMatchObject({ provider: "rein", delivery: "caller", label: expect.stringMatching(/^answer a\/b#1 /), request: { cwd: "/checkout", prompt: [{ type: "text", text: "Read." }] } });
    expect((t.specs[0]!.request as { parent: unknown }).parent).toBe(t.agent);
    expect(t.orders[0]).toMatchObject({ readOnly: true, effort: "high" });
    expect(t.events).toEqual([{ type: "command", text: "git show" }]);
    expect(t.disposed()).toBe(1);
    expect(t.order(String(t.specs[0]!.label))).toBeUndefined();
  });

  it("answer in the schema where one is given", async () => {
    const schema = { type: "object" };
    const t = host({ output: "{}", structured: { n: 3 } });
    expect((await t.ask({ schema })).structured).toEqual({ n: 3 });
    expect(t.specs[0]!.request).toMatchObject({ outputSchema: schema });
    await expect(host({ output: "three" }).ask({ schema })).rejects.toThrow("no answer");
  });

  it("that fail say why, and one that says nothing is no answer", async () => {
    await expect(host({ stopReason: "error", diagnostic: "model overloaded" }).ask()).rejects.toThrow("model overloaded");
    await expect(host({ output: " " }).ask()).rejects.toThrow("no answer");
    const refused = host("refuses");
    await expect(refused.ask()).rejects.toThrow("no room");
    expect(refused.order(String(refused.specs[0]!.label))).toBeUndefined();
  });

  it("are closed when the task is cancelled", async () => {
    const t = host("hangs");
    const abort = new AbortController();
    const reading = t.ask({ signal: abort.signal });
    setTimeout(() => abort.abort(new Error("cancelled by the owner")), 5);
    await expect(reading).rejects.toThrow("cancelled by the owner");
    expect(t.disposed()).toBeGreaterThan(0);
  });

  it("are not used where nobody holds them to reading, nor looked for where Rein is not mounted", async () => {
    const t = host({ output: "It prints hello." }, { asks: false });
    await expect(t.ask()).rejects.toThrow("not held to reading only");
    expect(t.disposed()).toBe(1);
    await expect(host({}, { providers: ["codex"] }).ask()).rejects.toThrow("not mounted");
  });
});
