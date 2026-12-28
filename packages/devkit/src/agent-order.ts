/**
 * What the plugin that starts an agent wants beyond what DSH's workflow engine
 * can pass on: how hard the agent thinks, the conversation it goes on in, and
 * to hear what became of both. The engine starts every agent under a label;
 * whoever provides the agent asks the event `AGENT_ORDER` with that label
 * (`ctx.bail`), and the plugin that knows the label answers.
 */
export const AGENT_ORDER = "tack/agent-order";

/** What an agent used. `cached` is the part of `input` that was read from the cache. */
export interface Tokens {
  input: number;
  cached: number;
  output: number;
}

export interface AgentOrder {
  /** Unsaid, or not offered by the model, the provider's own setting holds. */
  effort?: string;
  /** Go on in this conversation with these words. Where it does not open, the agent starts anew with its prompt. */
  resume?: { conversation: string; say: string };
  /** The conversation the agent is in; it can be resumed later. */
  started?(conversation: string): void;
  /** Once, at its end. */
  spent?(tokens: Tokens): void;
}
