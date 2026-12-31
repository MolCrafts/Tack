/** What the chief tells the agents of one step while the run goes: who hears it, how it is compared, and when it is withdrawn. */
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { LOOKS, signalsOf } from "../../packages/spur/src/loop/signals.ts";
import { type NewAdvice, Tuning } from "../../packages/spur/src/loop/tuning.ts";
import { happy, runSpur } from "../spur-loop.ts";

const MIN = 60_000;
const READ: NewAdvice = { step: "verify", text: "Read the diff before any whole file.", measure: "tokens" };

/** A journal on a clock of its own, and what the agents in it cost. */
function world(said = { effort: false, rounds: false }) {
  rs.useFakeTimers({ toFake: ["Date"], now: 0 });
  const journal = Journal.open("r");
  const over = new Set<string>();
  const tuning = new Tuning({ journal, areaOf: (slug) => slug[0]!.toUpperCase(), ended: (slug) => over.has(slug), said, usualRounds: 2 });
  const spent = (label: string, item: string | undefined, tokens = 1000) => {
    rs.setSystemTime(Date.now() + 2 * MIN);
    journal.write({ e: "spent", key: label, label, phase: "Verify", ...(item && { item }), answered: true, ms: MIN, waitMs: 0, prompt: 1, profile: { ms: MIN, toolMs: 0, requests: 1, lost: 0, tokens: { input: tokens, cached: 0, output: 0 }, first: tokens, peak: tokens, tools: {} } });
  };
  /** An item from its review to its end. */
  const item = (slug: string, repairs: number) => {
    spent(`review-${slug}`, slug);
    for (let n = 1; n <= repairs; n += 1) spent(`repair-${slug}-${n}`, slug);
    over.add(slug);
  };
  const verified = (times: number, tokens: number, area = "a") => {
    for (let n = 0; n < times; n += 1) spent(`verify-${area}${n}`, `${area}${n}`, tokens);
  };
  return { journal, tuning, spent, item, verified, over };
}

describe("advice", () => {
  afterEach(() => void rs.useRealTimers());

  it("is heard by every agent of its step, in its area, and says that no criterion changes", () => {
    const { tuning, verified } = world();
    verified(5, 1000);
    expect(tuning.put({ ...READ, area: "A" })).toMatchObject({ id: 1, state: "trial", before: { value: 1000, n: 5 } });
    expect(tuning.for("verify-a9", "A")).toContain("Read the diff before any whole file.");
    expect(tuning.for("verify-a9", "A")).toContain("what counts as a problem and what you may do stay as the task says");
    expect([tuning.for("verify-b1", "B"), tuning.for("review-a9", "A")]).toEqual(["", ""]);
  });

  it("stays when what it was to lower is clearly lower, and is withdrawn by itself when not", () => {
    for (const [tokens, state] of [[500, "kept"], [950, "withdrawn"]] as const) {
      const { tuning, verified } = world();
      verified(5, 1000);
      tuning.put(READ);
      verified(4, tokens);
      expect(tuning.judge()).toBeUndefined();
      verified(1, tokens);
      expect(tuning.judge()).toMatchObject({ state, after: { value: tokens, n: 5 } });
      expect(tuning.judge()).toBeUndefined();
      expect(tuning.for("verify-a", "A") === "").toBe(state === "withdrawn");
      expect(tuning.lines()[0]).toContain(`1 (${state}) to verify`);
    }
  });

  it("counts repairs over whole items: those looked at first after it, and ended", () => {
    const { tuning, item, spent, over } = world();
    for (const slug of ["a1", "a2", "a3"]) item(slug, 3);
    expect(tuning.put({ step: "review", text: "Name every place of a broken rule at once.", measure: "repairs" })).toMatchObject({ before: { value: 3, n: 3 } });
    // Begun before: its repairs say nothing about the advice.
    spent("repair-a1-4", "a1");
    item("b1", 1);
    item("b2", 1);
    item("b3", 1);
    over.delete("b3");
    expect(tuning.judge()).toBeUndefined();
    over.add("b3");
    expect(tuning.judge()).toMatchObject({ state: "kept", after: { value: 1, n: 3 } });
  });

  it("is not taken without anything to compare it with, too long, or beside another on trial", () => {
    const { tuning, verified } = world();
    verified(4, 1000);
    expect(tuning.put(READ)).toContain("too little to compare it with");
    verified(1, 1000);
    expect(tuning.put({ ...READ, text: "x".repeat(401) })).toContain("longer than 400");
    expect(tuning.lines()).toEqual(["your last one was not taken: it is longer than 400 characters"]);
    expect(tuning.put(READ)).toMatchObject({ id: 1 });
    expect(tuning.put({ ...READ, step: "review" })).toBe("advice 1 is still on trial");
    expect(tuning.drop(1)).toMatchObject({ state: "withdrawn" });
    expect(tuning.put(READ)).toMatchObject({ id: 2 });
  });
});

describe("effort and repair rounds", () => {
  afterEach(() => void rs.useRealTimers());

  it("are set for all or for one step or item, and only as far as the args leave them open", () => {
    const { tuning, journal } = world();
    expect([tuning.effortOf("impl-a", "Implement"), tuning.roundsOf("a")]).toEqual([undefined, 2]);
    expect(tuning.set({ effort: [{ step: "review", effort: "high" }, { step: "all", effort: "medium" }], rounds: [{ item: "a", rounds: 3 }] }).refused).toEqual([]);
    expect(["impl-a", "review-a", "lead-t-1"].map((label) => tuning.effortOf(label, "Implement"))).toEqual(["medium", "high", "medium"]);
    // What leads the run thinks as the args say.
    expect(tuning.effortOf("census-w1", "Census")).toBeUndefined();
    expect([tuning.roundsOf("a"), tuning.roundsOf("b")]).toEqual([3, 2]);
    expect(tuning.set({ effort: [{ step: "review", effort: "low" }], rounds: [{ item: "all", rounds: 9 }] })).toMatchObject({ done: [], refused: [expect.stringContaining("low"), expect.stringContaining("9")] });
    expect(journal.past().tuned).toMatchObject({ effort: { all: "medium", review: "high" }, rounds: { a: 3 } });

    const { tuning: fixed } = world({ effort: true, rounds: true });
    expect(fixed.set({ effort: [{ step: "all", effort: "xhigh" }], rounds: [{ item: "a", rounds: 5 }] }).refused).toHaveLength(2);
    expect([fixed.effortOf("impl-a", "Implement"), fixed.roundsOf("a")]).toEqual([undefined, 2]);
  });

  it("do not change for all while advice is compared, and agents under another effort are no comparison", () => {
    const { tuning, verified } = world();
    verified(5, 1000);
    tuning.put(READ);
    expect(tuning.set({ effort: [{ step: "all", effort: "medium" }], rounds: [{ item: "a", rounds: 3 }] })).toMatchObject({ done: ["repair rounds of a: 3"], refused: [expect.stringContaining("on trial")] });
    tuning.drop(1);
    rs.setSystemTime(Date.now() + MIN);
    tuning.set({ effort: [{ step: "all", effort: "medium" }] });
    expect(tuning.put(READ)).toContain("too little to compare it with");
  });
});

describe("in a run", () => {
  const ARGS = { target: "T", optimize_rounds: 0, max_waves: 1, backends: ["cpu"], chief_every: 0 };
  const list = [
    { ...READ, id: 1, at: "2026-01-01T00:00:00.000Z", state: "kept" as const, before: { value: 9, n: 5 }, after: { value: 5, n: 5 } },
    { ...READ, id: 2, step: "lead" as const, text: "Ask for everything at once.", at: "2026-01-01T00:00:00.000Z", state: "kept" as const, before: { value: 9, n: 5 }, after: { value: 5, n: 5 } },
  ];

  it("goes on in force when the run is carried on, and reaches the agents of its step alone", async () => {
    const journal = Journal.open("r");
    journal.write({ e: "tuned", advice: list, effort: {}, rounds: {} });
    const run = await runSpur(ARGS, happy(), { journal });
    const hears = (text: string) => run.calls.filter(({ prompt }) => prompt.includes(`HOW TO GO ABOUT IT, from the chief of staff, learnt from the items before this one:\n- ${text}`)).map(({ label }) => label.split("-")[0]);
    expect(new Set(hears(READ.text))).toEqual(new Set(["verify"]));
    expect(new Set(hears("Ask for everything at once."))).toEqual(new Set(["lead"]));
  });

  it("is said again to an agent that goes on in its conversation", async () => {
    const journal = Journal.open("r");
    journal.write({ e: "tuned", advice: [{ ...list[0]!, step: "repair" }], effort: {}, rounds: {} });
    const problem = { title: "p", kind: "bug", where: "src/a.py:10", evidence: "$ a\nnan", expected: "E", pre_existing: false };
    const run = await runSpur({ ...ARGS, require_perf: false }, happy({ verify: () => ({ status: "green", summary: "", test_commands: "pytest", backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true }], problems: [problem] }), recheck: () => ({ status: "green", summary: "", problems: [], full_check: false }) }), { journal, conversations: true });
    expect(run.calls.find(({ label }) => label.startsWith("repair-"))!.opts.resume!.say).toContain(READ.text);
  });

  it("has the chief choose the effort at the opening, unless the person said it", async () => {
    const opening = { why: "a small Python package", effort: [{ step: "all", effort: "medium" }], rounds: [] };
    const chief = (prompt: string) => (prompt.includes("OPENING: the run begins") ? opening : { summary: "s", findings: [], report: "r" });
    const open = await runSpur({ ...ARGS, effort: { lead: "medium" } }, happy({ chief }));
    const first = open.calls.find(({ label }) => label === "chief-1")!;
    expect(first.prompt).toContain("medium for a project of usual application code");
    expect(open.logs).toContain("chief: effort of all steps: medium");
    expect(open.calls.find(({ label }) => label === "verify-df-mp2")!.opts.effort).toBe("medium");
    expect(open.calls.findLast(({ label }) => label.startsWith("chief-"))!.prompt).toContain("Why: a small Python package");
    const said = await runSpur({ ...ARGS, effort: { code: "high" } }, happy({ chief }));
    expect(said.calls.some(({ prompt }) => prompt.includes("OPENING: the run begins"))).toBe(false);
    expect(said.calls.find(({ label }) => label === "verify-df-mp2")!.opts.effort).toBeUndefined();
  });

  it("skips an item whose code is not right after two rounds, whatever each was for, and takes no second attempt", async () => {
    let n = 0;
    const next = () => ({ title: `p${++n}`, kind: "bug", where: "src/a.py:10", evidence: "$ a\nnan", expected: "E", pre_existing: false });
    const run = await runSpur({ ...ARGS, require_perf: false }, happy({ verify: () => ({ status: "green", summary: "", test_commands: "pytest", backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true }], problems: [next()] }), recheck: () => ({ status: "red", summary: "", problems: [next()], full_check: false }) }), { conversations: true });
    expect(run.labels.filter((label) => label.startsWith("repair-"))).toHaveLength(2);
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(1);
    expect(run.value.landed).toEqual([]);
    expect(run.logs.some((line) => line.includes("Its 2 repair rounds are used up: skipped"))).toBe(true);
    // Its tests pass: whether it is merged all the same is decided, and going on is no choice.
    const decide = run.calls.find(({ label }) => label.startsWith("decide-"))!;
    expect(JSON.stringify(decide.opts.schema)).toContain('"accept","give_up"');
  });

  it("is asked of the chief with the profile before it, and what it may not be is said", async () => {
    const run = await runSpur(ARGS, happy({ chief: () => ({ summary: "s", findings: [], report: "r", advice: READ, why: "they read whole files" }) }));
    const asked = run.calls.find(({ label }) => label === "chief-1")!.prompt;
    expect(asked).toContain("WHERE THE TIME AND THE TOKENS WENT so far, by step");
    expect(asked).toContain("Never let it say what counts as a problem");
    expect(run.logs.some((line) => line.startsWith("chief: not taken: advice to verify: there is too little to compare it with"))).toBe(true);
    expect(run.value.report).toContain("not taken by Tack, whatever is said above: advice to verify");
  });

  it("wakes the chief when items are repaired again and again, or looking costs more than writing", () => {
    const calm = { now: 0, places: 10, used: Array(LOOKS).fill(9), waiting: 5, green: 0, greenFor: 0, leads: [], outcomes: [], files: {}, areas: [] };
    const keys = (more: object) => signalsOf({ ...calm, ...more }).map(({ key }) => key);
    expect(keys({ repairs: { a: 3, b: 1 }, read: { impl: { agents: 5, tokens: 9 }, repair: { agents: 5, tokens: 8 } } })).toEqual([]);
    expect(keys({ repairs: { a: 3, b: 5 } })).toEqual(["repairs"]);
    expect(keys({ read: { impl: { agents: 5, tokens: 9 }, repair: { agents: 5, tokens: 27 } } })).toEqual(["cost:repair"]);
    expect(keys({ read: { impl: { agents: 2, tokens: 9 }, repair: { agents: 5, tokens: 27 } } })).toEqual([]);
  });
});
