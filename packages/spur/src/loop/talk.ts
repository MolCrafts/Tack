/**
 * An agent that is asked again and again while the run goes, in one
 * conversation: a lead or the chief. It knows what was said before, and holds
 * no place in between. After TURNS turns a new agent takes over, from what
 * its full prompt tells it: a longer conversation costs more each time.
 */
import type { AgentCall, Worker } from "../core/engine.js";
import type { Calls } from "./calls.js";
import type { Journal } from "./journal.js";

const TURNS = 20;

export class Talk {
  private turns: number;
  private last: Promise<unknown> = Promise.resolve();

  /** Its turns are the steps `<name>-<n>`. `first`: the conversation it takes over at the very beginning. */
  constructor(
    private readonly name: string,
    private readonly deps: { calls: Pick<Calls, "serve" | "insist">; journal: Journal },
    private readonly first: () => Worker | undefined = () => undefined,
  ) {
    this.turns = deps.journal.count(`${name}-`);
  }

  /** One turn: `prompt` for an agent that knows nothing, `say(begins)` in the conversation, which is new to it when `begins`. */
  turn<T>(prompt: string, say: (begins: boolean) => string, call: Omit<AgentCall, "prompt" | "label" | "resume">): Promise<T | null> {
    return this.alone(() => {
      const begins = this.turns === 0;
      const before = this.conversation();
      this.turns += 1;
      const label = `${this.name}-${this.turns}`;
      let tried = 0;
      return this.deps.calls.insist(() => {
        // Where that conversation gave no answer, a new agent is asked.
        const resume = tried++ === 0 ? before : undefined;
        return this.deps.calls.serve<T>(prompt, { ...call, label, ...(resume !== undefined && { resume: { ...resume, say: say(begins) } }) });
      });
    });
  }

  /** Work that goes on in this conversation under a name of its own, where there is one: never at the same time as a turn. */
  within<T>(work: (agent: Worker | undefined) => Promise<T>): Promise<T> {
    return this.alone(() => work(this.conversation()));
  }

  private conversation(): Worker | undefined {
    if (this.turns === 0) return this.first();
    return this.turns % TURNS === 0 ? undefined : this.deps.journal.lastWorker(`${this.name}-`);
  }

  private alone<T>(work: () => Promise<T>): Promise<T> {
    const turn = this.last.then(work);
    this.last = turn.catch(() => undefined);
    return turn;
  }
}
