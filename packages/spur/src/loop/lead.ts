/**
 * The leads: one for each area, responsible for its items. A lead takes an
 * item on and says how much it needs, answers what a worker cannot settle,
 * says how a branch goes on that did not come right, and whether a finished
 * one is merged. It rules on nothing in between: worker and reviewer talk to
 * each other.
 *
 * A lead is one conversation for the whole run, and holds no place while
 * nothing waits for it. What comes in meanwhile is answered in one turn; the
 * lead of the only area goes on in the conversation of the census that found
 * the items. A ruling is kept in the journal under the key of its matter, so it
 * is not asked for twice.
 */
import { STEP } from "../core/prompt.js";
import type { Fact } from "../facts.js";
import type { Briefs } from "./briefs.js";
import type { Calls, Pass } from "./calls.js";
import type { Journal } from "./journal.js";
import type { Schemas } from "./schemas.js";
import { Talk } from "./talk.js";
import type { Item, Rulings, Ruling } from "./types.js";

/** Turns a matter may go without a ruling before it is left to whoever asked. */
const TRIES = 3;
/** Rulings a new lead is told of. */
const RECENT = 15;

export type MatterKind = "claim" | "question" | "stuck" | "merge";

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
  claim:
    "CLAIM: take the item on. Judge how hard it is, from the item and at most a short look. study: what has to be looked up first (which reference or code, and what it has to settle), only where a method must be understood or matched; usually ''. effort: medium; high where a passing test does not show that it is right (numerics, parallel or GPU code). " +
    "text: what you know of the place that item and brief do not say: path and function, an example to follow, what depends on it, the test to run, the trap. The worker has nothing else, and is not to search again for what you saw; '' when they say it all. give_up: it is done already, or not worth doing.",
  question: "QUESTION: an agent waits for your answer. go_on with one way to go, the smallest that serves. give_up only when the code cannot be made right in this attempt.",
  stuck:
    "STUCK: it did not come right in its rounds, or waits for a decision. go_on gives fresh rounds: name another way in text, not the same once more. accept, only where the matter allows it: what is held against it is wrong, or touches neither the acceptance nor anything that worked. give_up: it is not worth more; its branch is kept.",
  merge:
    "MERGE: accept is the rule, with the reason in one sentence. go_on sends it back, only when the acceptance is not met or something that worked is broken: all of it at once, and exactly what to do. What would be nicer is no reason. Accept an effect that git revert cannot undo only when the acceptance needs it. Tack runs the checks and the suites.",
};

export class Leads {
  private readonly queues = new Map<string, Waiting[]>();
  private readonly busy = new Set<string>();
  private readonly talks = new Map<string, Talk>();
  /** Since when each matter waits, by area. */
  private readonly since = new Map<string, Map<string, number>>();
  /** What the chief has to say to a lead at its next turn. */
  private readonly words = new Map<string, string[]>();
  /** The kinds of matter each lead was told how to rule on, in this part of the run. */
  private readonly told = new Map<string, Set<MatterKind>>();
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
              this.deps.log(`lead of ${area}, ${matter.kind} of ${matter.slug}: ${ruling.decision.replace("_", " ")}${ruling.study ? ` (first: ${ruling.study})` : ""}${ruling.text ? `: ${ruling.text}` : ""}`);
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
    const said = this.told.get(area);
    /** What a kind of matter is, once in a conversation. */
    const asked = (all: boolean) =>
      `${words.length > 0 ? `THE CHIEF OF STAFF SAYS, and it holds from now on: ${words.join("; ")}\n\n` : ""}` +
      `${kinds.map((kind) => (all || !said?.has(kind) ? HOW[kind] : `${kind.toUpperCase()}: as before.`)).join("\n")}\nTHE ITEMS OF YOUR AREA now:\n${this.deps.standing(area).map((line) => `- ${line}`).join("\n") || "- none"}\n\n` +
      `${matters.map(({ id, kind, text }) => `MATTER ${id} (${kind}): ${text}`).join("\n\n")}\n\n` +
      "Return one ruling for each matter, under its id; whoever reads its text sees nothing else of yours. In briefs only what coming items need and the brief lacks or has wrong." +
      this.deps.advice(area);
    const role =
      `You LEAD the area ${area} (${this.deps.areas.find(({ id }) => id === area)!.name}) to the end of this run, and answer for what goes into the target branch. A worker does each item, a reviewer checks it, and the two settle what is wrong. ` +
      "What waits for you is below. Somebody waits: look into code, diff or evidence only where a ruling rests on it. Change no file and start no job. Accuracy, tolerances, speeds and tests are not yours to loosen; an acceptance no program can meet may be brought to the nearest limit that still catches a wrong result.\n\n";
    const answer = await this.talk(area).turn<Rulings>(
      law + STEP + role + briefs.text(area) + this.recent(area) + asked(true),
      (begins) => (begins ? `Your census is done. ${role}` : "") + asked(begins),
      { phase: "Lead", schema: schemas.rulings, readOnly: true },
    );
    if (answer !== null) this.told.set(area, new Set([...(this.told.get(area) ?? []), ...kinds]));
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
