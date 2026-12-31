/** What each agent has to answer, in the JSON Schema subset the engine accepts. ./types.ts reads the answers' types from here. */
import { SETTABLE } from "../core/effort.js";
import { ADVISED, ALL, MEASURES } from "./tuning.js";

/** An answer that follows the schema `S`. */
export type Answer<S> = S extends { enum: readonly (infer V)[] } ? V
  : S extends { type: "string" } ? string
  : S extends { type: "number" } ? number
  : S extends { type: "boolean" } ? boolean
  : S extends { items: infer I } ? Answer<I>[]
  : S extends { properties: infer P } ? { [K in keyof P]: Answer<P[K]> }
  : undefined;

const said = (description?: string) => description !== undefined && { description };
const text = (description?: string) => ({ type: "string" as const, ...said(description) });
const number = (description?: string) => ({ type: "number" as const, ...said(description) });
const whole = (description?: string) => ({ ...number(description), type: "integer" as "number" });
const flag = (description?: string) => ({ type: "boolean" as const, ...said(description) });
const oneOf = <const V extends string>(values: readonly V[], description?: string) => ({ ...text(description), enum: values });
const list = <I>(items: I, description?: string) => ({ type: "array" as const, items, ...said(description) });
/** `sure` is in every answer, `maybe` where there is something to say. */
const object = <Sure extends object, Maybe extends object = object>(sure: Sure, maybe?: Maybe, description?: string) => ({ type: "object" as const, required: Object.keys(sure), properties: { ...sure, ...maybe } as Sure & Partial<Maybe>, ...said(description) });

const STATUS = ["green", "red", "blocked"] as const;

/** What a step of an item is asked for: `timed`, a speed; `jobs`, what its molq jobs used; and the backends it is about, the CPU among them. */
export interface Asked {
  timed: boolean;
  jobs: boolean;
  backends: readonly string[];
}

const briefs = list(
  object({ area: text() }, {
    code: text("which file holds what, and how they hang together"),
    oracle: text("where the oracle has it"),
    commands: text("the quickest build and test"),
    conventions: text("how things are done here, and decisions that hold"),
    pitfalls: text("what cost time or was tried in vain"),
  }),
  "changes to area briefs; [] when none. A part you give replaces the old one, so carry over what is right; at most 1500 characters each",
);

const itemIn = (areas: readonly { id: string }[]) =>
  object(
    {
      ...(areas.length > 0 && { area: oneOf(areas.map(({ id }) => id)) }),
      slug: text("kebab-case, the same one in every census"),
      kind: oneOf(["capability", "backend", "perf", "refactor", "tooling"], "refactor: only for an entry of the ledger"),
      title: text(),
      acceptance: text("how one sees that it is right; every demand of the source, in its words"),
      after: list(text(), "slugs of items that bring what it builds on and the tree lacks; [] when you looked and all is there"),
    },
    {
      rationale: text(),
      oracle_ref: text("what in the oracle defines it, and where the numbers to compare with come from"),
      files: text("the places you came across that matter for it: path, function, what is there"),
      backends: list(text()),
      entry_point: text("how a user reaches it"),
      shared_cause: text(),
      closes: list(text(), "ids of the other gaps it closes"),
      irreversible: text("what a git revert would not undo; '' when nothing"),
      benchmark: text("only where a speed is asked for: the smallest input that answers it, and the command"),
      continue_branch: text("the branch of unfinished work"),
      continue_why: text("where that stopped"),
      touches: list(text(), "existing files it edits, as paths in the repository"),
    },
  );

const census = (item: ReturnType<typeof itemIn>) => object({ gaps_remaining: whole(), items: list(item), summary: text() }, { briefs });

/** What a backend did; only where that says more than the status: a backend besides the CPU, or a time. */
const rows = ({ timed, backends }: Asked) =>
  list(
    object(
      {
        backend: oneOf(backends),
        ...(backends.length > 1 && { built: flag(), ran: flag("on a device") }),
        ...(timed && { threads: whole("CPU threads that really computed in it, over all processes; 0 when untimed") }),
      },
      { ...(timed && { t_s: number("wall time on the benchmark"), t_before_s: number("perf items: the same on the target branch") }) },
    ),
  );

const times = (oracle: string) => ({ t_oracle_s: number(oracle), oracle_threads: whole("threads that really computed in it") });

/** What every step of an item may say besides. */
const besides = ({ jobs }: Asked) => ({
  waits_for: list(text(), 'only when not green: slugs of the items that must be merged first, or "owner" for a decision that is not yours'),
  question: object({ stuck: text("what stops you, complete in itself"), options: text(), prefers: text("the one you would take, and why") }, {}, "only when blocked: what you cannot settle; your lead answers"),
  // What a job used, for ./pareto.ts.
  ...(jobs && {
    resource_logs: list(
      object({}, {
        task_class: oneOf(["build", "test", "bench", "verify"]),
        backend: text(),
        cluster: text(),
        job_ref: text(),
        cpus: whole(),
        memory_gib: number(),
        gpus: whole(),
        time_limit_seconds: whole(),
        queue_s: number(),
        run_s: number(),
        peak_rss_gib: number(),
        outcome: oneOf(["ok", "oom", "timeout", "gpu_idle", "failed"]),
        raw_log_excerpt: text(),
      }),
    ),
  }),
});

const stage = (asked: Asked) =>
  object(
    { status: oneOf(STATUS), summary: text("what you did and left, in a few sentences") },
    {
      branch: text(),
      head_sha: text(),
      test_commands: text("the exact commands you ran"),
      handover: text("what the next one would have to find out again: the places that matter as path:line with what is there, who calls what you changed, the quickest test, what you looked up and decided, and why. Facts, at most 2000 characters, whole again after a repair"),
      evidence: list(
        object({ backend: oneOf(asked.backends), entry_point: text(), public: flag("false for an internal or test-only way in"), command: text(), state: text("what came out"), path: text("the file with the output") }),
        "how you used what is new to a user, once for each backend that runs; else []",
      ),
      ...(asked.timed && { backends: rows(asked), ...times("the oracle on the same benchmark, if you timed it") }),
      ...besides(asked),
    },
  );

const review = (asked: Asked) =>
  object(
    {
      status: oneOf(STATUS, "blocked: you could not look"),
      summary: text("your judgement in one or two sentences, for the lead"),
      test_commands: text(),
      tests_ok: flag("nothing that you ran failed"),
      ...((asked.timed || asked.backends.length > 1) && { backends: rows(asked) }),
      problems: list(
        object({
          title: text("short; the same one while the problem is there"),
          kind: oneOf(["acceptance", "broken"]),
          where: text("file:line"),
          evidence: text(),
          expected: text(),
          test: text("the test you committed for it and the command that runs it; '' where no test can show it"),
        }),
      ),
      suggestions: list(object({ title: text(), where: text(), change: text() }, { fault: flag("a fault the target branch has already") })),
    },
    {
      head_sha: text("the head of the branch as you leave it"),
      irreversible: text("what a git revert of the branch would not undo; '' when nothing"),
      ...(asked.timed && { ...times("the oracle on the same benchmark"), no_oracle_time: text("only when the oracle cannot run this at all: what it lacks, and how you made sure") }),
      ...besides(asked),
    },
  );

const merged = object(
  { status: oneOf(STATUS), summary: text(), rerun: oneOf(["nothing", "quick", "affected", "all"]), why: text("one sentence: what makes that enough") },
  { head_sha: text() },
);

const settling = object({ status: oneOf(STATUS), summary: text("one sentence: how both sides were kept, or what was mended") });

const culprits = object({
  cause: oneOf(["branches", "machine", "older"], "branches: merged ones broke it; machine: the code is right and the run was not (disk, a killed job, load: the test passes when repeated); older: it failed before any of them"),
  summary: text(),
  culprits: list(
    object({
      slug: text(),
      tests: list(text(), "the failures it causes, by their names in FAILING; [] when none were given"),
      why: text("the failing test, the file, and what its author must change"),
    }),
  ),
});

const deliver = object(
  { status: text(), summary: text(), merged: list(text(), "slugs merged (merge) or opened as PRs (pr)"), failed: list(text()) },
  {
    reasons: list(object({ slug: text(), why: text("the conflict or the failing test, so that its author can fix it") }), "one per failed slug"),
    head: text(),
    prs: list(text(), "PR urls, when delivering as PRs"),
  },
);

const rulings = object(
  {
    rulings: list(
      object(
        {
          id: text("the id of the matter, copied exactly"),
          decision: oneOf(["go_on", "accept", "give_up"], "claim and question: go_on or give_up; stuck and merge: accept, go_on or give_up"),
          text: text(),
        },
        {
          effort: oneOf(SETTABLE, "claim only: how hard its worker thinks"),
          parts: list(object({ slug: text(), title: text(), acceptance: text(), after: list(text(), "parts it builds on") }, { files: text() }), "claim only: what other workers do before it; [] as a rule"),
        },
      ),
    ),
  },
  { briefs },
);

/** What the chief sets for the agents: at the opening of a run, and at every look. */
const levers = {
  effort: list(object({ step: oneOf([ALL, ...ADVISED]), effort: oneOf(SETTABLE) }), "how hard the agents think from now on; [] leaves it as it is"),
  rounds: list(object({ item: text(`slug of the item, or ${ALL}`), rounds: whole() }), "how often the code of an item may be repaired before the item is skipped, 1 to 5; [] leaves it as it is"),
};

const opening = object({ why: text("one or two sentences"), ...levers });

const steering = (item: ReturnType<typeof itemIn>, change: boolean) =>
  object(
    {
      summary: text(),
      findings: list(
        object({
          key: text("kebab-case name of the cause, the same one every time it recurs"),
          detail: text(),
          count: whole("times seen in the ledger's ## findings, this wave included"),
        }),
      ),
      report: text("for the person who started the run, when the step asks for it; '' otherwise"),
    },
    {
      proposal: object(
        {
          finding: text("key of the recurring finding it ends"),
          fix: oneOf(["tool", "check"]),
          title: text(),
          acceptance: text("how to see that the finding can no longer happen unnoticed"),
        },
        { files: text() },
      ),
      regressions: list(text(), "what the product did before and no longer does"),
      ...(change && { change: object({ step: oneOf(ADVISED), measure: oneOf(MEASURES), reason: text(), effect: text() }, { area: text() }) }),
      why: text("one or two sentences: why you pulled the levers you pulled now; '' when you pulled none"),
      shares: list(object({ area: text(), share: number() }), "how the places are divided among the areas: 1 is the usual share, 2 twice as much. An area left out has 1. [] leaves it as it is"),
      first: list(text(), "slugs of items that go before all others; the whole list, which replaces the last one"),
      hold_new: flag("true: nothing new is begun until you say otherwise"),
      advice: object(
        {
          step: oneOf(ADVISED),
          text: text("at most 400 characters, complete in itself; '' for no advice"),
          measure: oneOf(MEASURES, "what it is to lower: repairs of each item, or tokens or minutes of each agent of the step"),
        },
        { area: text("only for the agents of this area; '' for all") },
        "how all agents of one step are to work from now on; left out usually",
      ),
      ...levers,
      drop_advice: list(whole(), "numbers of advice you take back; [] usually"),
      items: list(item, "new items, at most three; [] usually"),
      areas: list(
        object({ id: text("letters, digits, dots or dashes"), name: text(), from: text("the area it is taken out of"), items: list(text(), "slugs of the items that go with it") }),
        "parts of an area that get a lead of their own; [] usually",
      ),
      words: list(object({ area: text(), text: text() }), "what a lead is to know or do; [] usually"),
      briefs,
    },
  );

/** A change of Spur itself (./chief-change.ts): the commit of the chief, and what Rein says of it. */
export const edited = object({ sha: text("Full commit id, or empty if unable") });
export const inspected = object({ sha: text(), correct: flag(), preserved: flag(), why: text() });

export type Schemas = ReturnType<typeof schemas>;

/** `change`: the chief may propose a change of Spur itself. */
export function schemas(areas: readonly { id: string }[], change: boolean) {
  const item = itemIn(areas);
  return { census: census(item), stage, review, merged, settling, culprits, steering: steering(item, change), opening, deliver, rulings };
}
