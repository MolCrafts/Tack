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
  slug: string;
  since: number;
  tries: number;
  resolve(ruling: Ruling | null): void;
  reject(error: unknown): void;
}

/** One lead: its conversation, and what lies before it. */
interface Desk {
  talk: Talk;
  waiting: Waiting[];
  /** It is being asked, turn after turn, until nothing waits. */
  busy: boolean;
  /** What the chief has to say to it at its next turn. */
  words: string[];
  /** The kinds of matter it was told how to rule on, in this part of the run. */
  told: Set<MatterKind>;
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
  private readonly desks = new Map<string, Desk>();

  constructor(private readonly deps: LeadsDeps) {}

  /** Whether an item waits for its lead: it uses no place then. */
  waits(slug: string, kind?: MatterKind): boolean {
    return [...this.desks.values()].some(({ waiting }) => waiting.some((one) => one.slug === slug && (kind === undefined || one.kind === kind)));
  }

  /** What waits for each lead, and since when. */
  waiting(): { area: string; matters: number; since: number }[] {
    return [...this.desks].filter(([, { waiting }]) => waiting.length > 0).map(([area, { waiting }]) => ({ area, matters: waiting.length, since: Math.min(...waiting.map(({ since }) => since)) }));
  }

  /** The chief speaks to a lead, who hears it with the next matter. */
  tell(area: string, text: string): void {
    this.desk(area).words.push(text);
  }

  /** What was said and not heard yet. */
  unheard(): { area: string; text: string }[] {
    return [...this.desks].flatMap(([area, { words }]) => words.map((text) => ({ area, text })));
  }

  /** The lead's ruling; null when there is none after TRIES turns. */
  readonly ask: AskLead = async (item, matter) => {
    const { areas, journal } = this.deps;
    const { key, pass } = matter;
    const area = (areas.find(({ id }) => id === item.area) ?? areas[0]!).id;
    if ((journal.answer(key)?.at ?? -1) <= (pass?.at ?? -1)) {
      const ruling = await new Promise<Ruling | null>((resolve, reject) => {
        this.desk(area).waiting.push({ ...matter, slug: item.slug, since: Date.now(), tries: 0, resolve, reject });
        void this.serve(area);
      });
      if (ruling === null) return null;
    }
    const { at, value } = journal.answer(key)!;
    if (pass !== undefined) pass.at = at;
    return value as Ruling;
  };

  private desk(area: string): Desk {
    const { areas, journal } = this.deps;
    let desk = this.desks.get(area);
    if (desk === undefined) {
      // The first lead of the only area goes on in the conversation of the census, which has just read everything.
      const talk = new Talk(`lead-${area}`, this.deps, () => (areas.length === 1 ? journal.lastWorker("census-w") : undefined));
      this.desks.set(area, (desk = { talk, waiting: [], busy: false, words: [], told: new Set() }));
    }
    return desk;
  }

  /** Answers what waits for one lead, turn after turn, until nothing does. */
  private async serve(area: string): Promise<void> {
    const { journal, log, fact } = this.deps;
    const desk = this.desk(area);
    if (desk.busy) return;
    desk.busy = true;
    // What is asked in the same moment is answered in the same turn.
    await new Promise((next) => setImmediate(next));
    while (desk.waiting.length > 0) {
      const now = [...desk.waiting];
      const over = (matter: Waiting) => void desk.waiting.splice(desk.waiting.indexOf(matter), 1);
      try {
        const answer = await this.turn(area, desk, now);
        for (const matter of now) {
          const { key, kind, slug, asked } = matter;
          const ruling = answer?.rulings.find(({ id }) => id === key);
          if (ruling === undefined && answer !== null && ++matter.tries < TRIES) continue;
          over(matter);
          if (ruling === undefined) {
            log(`lead of ${area}, ${kind} of ${slug}: no ruling`);
            matter.resolve(null);
            continue;
          }
          const { id: _, ...value } = ruling;
          const { decision, study, text } = value;
          journal.write({ e: "answer", key, value });
          log(`lead of ${area}, ${kind} of ${slug}: ${decision.replace("_", " ")}${study ? ` (first: ${study})` : ""}${text ? `: ${text}` : ""}`);
          fact({ fact: "ruling", area, slug, kind, decision, text, ...(asked !== undefined && { asked }) });
          matter.resolve(value);
        }
      } catch (error) {
        for (const matter of now) {
          over(matter);
          matter.reject(error);
        }
      }
    }
    desk.busy = false;
  }

  private async turn(area: string, { talk, words, told }: Desk, matters: readonly Waiting[]): Promise<Rulings | null> {
    const { areas, law, schemas, briefs, standing, advice, log } = this.deps;
    const kinds = [...new Set(matters.map(({ kind }) => kind))];
    const heard = words.splice(0);
    /** What a kind of matter is, once in a conversation. */
    const asked = (all: boolean) =>
      `${heard.length > 0 ? `THE CHIEF OF STAFF SAYS, and it holds from now on: ${heard.join("; ")}\n\n` : ""}` +
      `${kinds.map((kind) => (all || !told.has(kind) ? HOW[kind] : `${kind.toUpperCase()}: as before.`)).join("\n")}\nTHE ITEMS OF YOUR AREA now:\n${standing(area).map((line) => `- ${line}`).join("\n") || "- none"}\n\n` +
      `${matters.map(({ key, kind, text }) => `MATTER ${key} (${kind}): ${text}`).join("\n\n")}\n\n` +
      "Return one ruling for each matter, under its id; whoever reads its text sees nothing else of yours. In briefs only what coming items need and the brief lacks or has wrong." +
      advice(area);
    const role =
      `You LEAD the area ${area} (${areas.find(({ id }) => id === area)!.name}) to the end of this run, and answer for what goes into the target branch. A worker does each item, a reviewer checks it, and the two settle what is wrong. ` +
      "What waits for you is below. Somebody waits: look into code, diff or evidence only where a ruling rests on it. Change no file and start no job. Accuracy, tolerances, speeds and tests are not yours to loosen; an acceptance no program can meet may be brought to the nearest limit that still catches a wrong result.\n\n";
    const answer = await talk.turn<Rulings>(
      law + STEP + role + briefs.text(area) + this.recent(area) + asked(true),
      (begins) => (begins ? `Your census is done. ${role}` : "") + asked(begins),
      { phase: "Lead", schema: schemas.rulings, readOnly: true },
    );
    if (answer === null) words.unshift(...heard);
    else for (const kind of kinds) told.add(kind);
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
