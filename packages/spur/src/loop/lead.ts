/**
 * The leads: one for each area, responsible for its items. Workers do one
 * step each; the lead gives them their order, checks the plan before anybody
 * writes, answers what they ask, reads what the reviewer and the verifier
 * found, and says whether a finished branch goes on to its merge.
 *
 * A lead holds no place while nothing waits for it. What comes in meanwhile
 * is answered in one turn of its conversation, which goes on where the
 * provider keeps it (the first one in the conversation of the census that
 * found the items); a new agent begins with the
 * brief of the area and what was ruled before. A ruling is kept in the
 * journal under the key of its matter, so it is not asked for twice.
 */
import { STEP } from "../core/prompt.js";
import type { Fact } from "../facts.js";
import type { Briefs } from "./briefs.js";
import type { Calls, Pass } from "./calls.js";
import type { Journal } from "./journal.js";
import type { Schemas } from "./schemas.js";
import { Talk } from "./talk.js";
import type { Worker } from "../core/engine.js";
import type { Item, Rulings, Ruling } from "./types.js";

/** Turns a matter may go without a ruling before it is left to whoever asked. */
const TRIES = 3;
/** Rulings a new lead is told of. */
const RECENT = 15;

export type MatterKind = "order" | "plan" | "question" | "report" | "merge";

/** Something a lead has to rule on; `text` says all there is to know about it. */
export interface Matter {
  kind: MatterKind;
  text: string;
  /** Where the journal keeps the ruling. */
  key: string;
  /** The question of a worker, as it asked it. */
  asked?: string;
  pass?: Pass;
}

export type AskLead = (item: Item, matter: Matter) => Promise<Ruling | null>;

interface Waiting extends Matter {
  id: string;
  slug: string;
  tries: number;
  resolve(ruling: Ruling | null): void;
  reject(error: unknown): void;
}

export interface LeadsDeps {
  areas: readonly { id: string; name: string }[];
  law: string;
  schemas: Schemas;
  calls: Pick<Calls, "serve" | "insist">;
  journal: Journal;
  briefs: Briefs;
  /** Where every item of an area stands, a line each. */
  standing(area: string): string[];
  /** What the chief tells every lead of this area, "" for nothing. */
  advice(area: string): string;
  log(message: string): void;
  fact(fact: Fact): void;
}

const HOW: Record<MatterKind, string> = {
  order:
    "ORDER: make a work order of an item before anybody begins it. theory=false when what to change is clear from the item and the code (a rule to enforce, a wrong bound, a missing check): then the worker who writes begins at once, so say in text what to do and where, step by step, and name in touches the files it edits; theory=true when an algorithm has to be understood, derived or designed first: then say in text what the theory has to settle. " +
    "Say also why this item now, which interfaces must stay as they are, and where its reference numbers come from. Name in waits_for the items of this run or the ledger that must be merged before (they must be real prerequisites; otherwise []). give_up when it is done already or not worth doing, with the reason in text. ",
  plan: "PLAN: check a plan before anybody writes it. Is everything it builds on in the target branch now? What is missing and belongs to another item goes in waits_for. Can its reference numbers be had the way it says, and do they test what the acceptance asks? Is its benchmark the smallest that answers the question (SIZE in BENCHMARK), and does it check its own result? Does it fit the decisions of this area? go_on, with what the writer must know beyond the plan in text ('' when nothing); redo when it has to be thought through again, with what is wrong in it. ",
  question: "QUESTION: a worker stopped and gave up its place until you answer. go_on with the answer in text: one way to go, not a choice between several; the worker follows it above the plan. You decide, also where two rules pull apart: take what each is there for, and choose the smallest step that serves both. A wording, a document, a table or what a tool cannot do never ends an attempt: say how it is written, or that it stays as it is and who takes it up later. give_up only when the code itself cannot be made right in this attempt, with the reason. An answer that later items need belongs in the brief, too. ",
  report:
    "REPORT: somebody who did not write the branch found these problems. Each is repaired unless you list it in refused with the reason: only when you have shown that it is wrong, or that it does not touch the acceptance, the rules of the project or a user. Look at the evidence and the code first; what is right is repaired, however late. Not touching a user is this, too: the input was thought up to break the code, and no file, example, page or rule of the project has such a one, whoever it is said to happen to. Refuse that at once: every round costs a repair, a reading and a run of the tests, and there is always one more such case. In text say how the repair is to go, and whether the problems share a cause that calls for another approach. Of the faults that the target branch has too, take those without which the acceptance or the rule this item enforces does not hold: found at the merge, they would cost the item another attempt. The others go to the ledger. " +
    "LOOK AHEAD TO THE MERGE: you will be asked to accept this branch when it is verified. Look now for what you would send it back for then (the acceptance, the rules of the project for benchmarks, tests and documentation, a check or a timing that compares with no independent reference) and put it into text too, so that it is done in this same repair. ",
  merge:
    "MERGE: a branch passed its checks. It goes into the target branch only when you accept it. Read what the reviewer and the verifier say, and what is held against it; compare the result with the acceptance. accept, with your reason in text; go_on to send it back, only for what the acceptance or a written rule asks for, and with all of it at once and exactly what is to be done: each return costs a repair and another check. That a report is older than the last small repair, or that tests should run once more, is no reason: Tack runs them itself before and after the merge. What would merely be nicer goes to the brief or the ledger; give_up when you cannot settle it: the chief of staff decides then. An effect that a git revert would not undo is accepted only when the acceptance cannot be met without it. ",
};

export class Leads {
  private readonly queues = new Map<string, Waiting[]>();
  private readonly busy = new Set<string>();
  private readonly talks = new Map<string, Talk>();
  /** Since when each matter waits, by area. */
  private readonly since = new Map<string, Map<string, number>>();
  /** What the chief has to say to a lead at its next turn. */
  private readonly words = new Map<string, string[]>();
  /** What each item waits for. */
  private readonly waitingFor = new Map<string, MatterKind[]>();

  constructor(private readonly deps: LeadsDeps) {}

  /** Whether an item waits for its lead: it uses no place then. */
  waits(slug: string, kind?: MatterKind): boolean {
    const kinds = this.waitingFor.get(slug) ?? [];
    return kind === undefined ? kinds.length > 0 : kinds.includes(kind);
  }

  /** What waits for each lead, and since when. */
  waiting(): { area: string; matters: number; since: number }[] {
    return [...this.since].filter(([, open]) => open.size > 0).map(([area, open]) => ({ area, matters: open.size, since: Math.min(...open.values()) }));
  }

  /** The chief speaks to a lead, who hears it with the next matter. */
  tell(area: string, text: string): void {
    this.words.set(area, [...(this.words.get(area) ?? []), text]);
  }

  /** What was said and not heard yet. */
  unheard(): { area: string; text: string }[] {
    return [...this.words].flatMap(([area, texts]) => texts.map((text) => ({ area, text })));
  }

  /** The lead's ruling; null when there is none after TRIES turns. */
  readonly ask: AskLead = async (item, { kind, text, key, pass, asked }) => {
    const kept = this.deps.journal.answer(key);
    if (kept !== undefined && kept.at > (pass?.at ?? -1)) {
      if (pass !== undefined) pass.at = kept.at;
      return kept.value as Ruling;
    }
    const area = this.areaOf(item);
    const waiting = this.waitingFor.get(item.slug) ?? [];
    this.waitingFor.set(item.slug, waiting);
    waiting.push(kind);
    const open = this.since.get(area) ?? new Map<string, number>();
    this.since.set(area, open);
    open.set(key, Date.now());
    try {
      const ruling = await new Promise<Ruling | null>((resolve, reject) => {
        const queue = this.queues.get(area) ?? [];
        this.queues.set(area, queue);
        queue.push({ kind, text, key, ...(asked !== undefined && { asked }), id: key, slug: item.slug, tries: 0, resolve, reject });
        void this.serve(area);
      });
      if (ruling !== null && pass !== undefined) pass.at = this.deps.journal.answer(key)!.at;
      return ruling;
    } finally {
      waiting.splice(waiting.indexOf(kind), 1);
      open.delete(key);
    }
  };

  /** Does work that goes on in the lead's own conversation, where there is one. */
  within<T>(area: string | undefined, work: (lead: Worker | undefined) => Promise<T>): Promise<T> {
    return this.talk(this.areaOf(area === undefined ? {} : { area })).within(work);
  }

  private talk(area: string): Talk {
    const { areas, journal } = this.deps;
    let talk = this.talks.get(area);
    if (talk === undefined) {
      // The first lead of the only area goes on in the conversation of the census, which has just read everything.
      talk = new Talk(`lead-${area}`, this.deps, () => (areas.length === 1 ? journal.lastWorker("census-w") : undefined));
      this.talks.set(area, talk);
    }
    return talk;
  }

  private areaOf({ area }: Pick<Item, "area">): string {
    return this.deps.areas.find(({ id }) => id === area)?.id ?? this.deps.areas[0]!.id;
  }

  /** Answers what waits for one lead, turn after turn, until nothing does. */
  private async serve(area: string): Promise<void> {
    if (this.busy.has(area)) return;
    this.busy.add(area);
    const queue = this.queues.get(area)!;
    try {
      // What is asked in the same moment is answered in the same turn.
      await new Promise((next) => setImmediate(next));
      while (queue.length > 0) {
        const now = queue.splice(0);
        try {
          const answer = await this.turn(area, now);
          for (const matter of now) {
            const ruling = answer?.rulings.find(({ id }) => id === matter.id);
            if (ruling !== undefined) {
              const { id: _, ...value } = ruling;
              this.deps.journal.write({ e: "answer", key: matter.key, value });
              this.deps.log(`lead of ${area}, ${matter.kind} of ${matter.slug}: ${ruling.decision.replace("_", " ")}${ruling.refused?.length ? `, refused ${ruling.refused.map(({ title, why }) => `"${title}" (${why})`).join("; ")}` : ""}${ruling.text ? `: ${ruling.text}` : ""}`);
              this.deps.fact({ fact: "ruling", area, slug: matter.slug, kind: matter.kind, decision: ruling.decision, text: ruling.text, ...(matter.asked !== undefined && { asked: matter.asked }) });
              matter.resolve(value);
            } else if (answer === null || ++matter.tries >= TRIES) {
              this.deps.log(`lead of ${area}, ${matter.kind} of ${matter.slug}: no ruling`);
              matter.resolve(null);
            } else queue.push(matter);
          }
        } catch (error) {
          for (const matter of now) matter.reject(error);
        }
      }
    } finally {
      this.busy.delete(area);
    }
  }

  private async turn(area: string, matters: readonly Waiting[]): Promise<Rulings | null> {
    const { law, schemas, briefs, log } = this.deps;
    const kinds = [...new Set(matters.map(({ kind }) => kind))];
    const words = this.words.get(area) ?? [];
    this.words.delete(area);
    const asked =
      `${words.length > 0 ? `THE CHIEF OF STAFF SAYS, and it holds from now on: ${words.join("; ")}\n\n` : ""}` +
      `${kinds.map((kind) => HOW[kind]).join("\n")}\nTHE ITEMS OF YOUR AREA now:\n${this.deps.standing(area).map((line) => `- ${line}`).join("\n") || "- none"}\n\n` +
      `${matters.map(({ id, kind, text }) => `MATTER ${id} (${kind}): ${text}`).join("\n\n")}\n\n` +
      "Return one ruling for every matter, under its id. A text is complete in itself: whoever reads it sees nothing else of yours. In briefs return only what coming items of the area need and the brief lacks or has wrong." +
      this.deps.advice(area);
    const role =
      `You are the LEAD of the area ${area} (${this.deps.areas.find(({ id }) => id === area)!.name}) in this run. Workers do the work, one step each; you see to it that each has what it needs, and you answer for what goes into the target branch. ` +
      "What waits for you is below as matters. Look into the code, the diff or the evidence where a ruling rests on it, and only so far: workers wait. You change no file, commit nothing and start no job. PROJECT LAW stands: accuracy, tolerances and tests are not yours to loosen. An acceptance that no program can meet may be brought to the nearest limit that can be met and still catches a wrong result, shown with numbers. ";
    const answer = await this.talk(area).turn<Rulings>(law + STEP + role + briefs.text(area) + this.recent(area) + asked, (begins) => (begins ? `Your census is done, and you go on with another task. ${role}` : "") + asked, { phase: "Lead", schema: schemas.rulings, readOnly: true });
    // Not heard: the next turn says it again.
    if (answer === null && words.length > 0) this.words.set(area, [...words, ...(this.words.get(area) ?? [])]);
    for (const line of briefs.put(answer?.briefs?.map((brief) => ({ ...brief, area })))) log(line);
    return answer;
  }

  /** What was ruled lately in this area, for a lead that was not there. */
  private recent(area: string): string {
    const rulings = this.deps.journal
      .rulings()
      .filter(({ slug }) => this.deps.standing(area).some((line) => line.startsWith(`${slug}:`)))
      .slice(-RECENT)
      .map(({ key, ruling }) => `- ${key}: ${ruling.decision}${ruling.text ? `: ${ruling.text}` : ""}`);
    return rulings.length === 0 ? "" : `RULED LATELY in this area, by you or the lead before you:\n${rulings.join("\n")}\n\n`;
  }
}
