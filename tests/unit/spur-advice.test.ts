/** What the chief tells the agents of one step while the run goes: who hears it, how it is compared, and when it is withdrawn. */
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { LOOKS, signalsOf } from "../../packages/spur/src/loop/signals.ts";
import { type NewAdvice, Tuning } from "../../packages/spur/src/loop/tuning.ts";
import { happy, runSpur } from "../spur-loop.ts";

const MIN = 60_000;
const READ: NewAdvice = { step: "verify", text: "Read the diff before any whole file.", measure: "tokens" };

/** A journal on a clock of its own, and what the agents in it cost. */
function world() {
  rs.useFakeTimers({ toFake: ["Date"], now: 0 });
  const journal = Journal.open("r");
  const over = new Set<string>();
  const tuning = new Tuning({ journal, areaOf: (slug) => slug[0]!.toUpperCase(), ended: (slug) => over.has(slug) }, []);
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

describe("in a run", () => {
  const ARGS = { target: "T", optimize_rounds: 0, max_waves: 1, backends: ["cpu"], chief_every: 0 };
  const list = [
    { ...READ, id: 1, at: "2026-01-01T00:00:00.000Z", state: "kept" as const, before: { value: 9, n: 5 }, after: { value: 5, n: 5 } },
    { ...READ, id: 2, step: "lead" as const, text: "Ask for everything at once.", at: "2026-01-01T00:00:00.000Z", state: "kept" as const, before: { value: 9, n: 5 }, after: { value: 5, n: 5 } },
  ];

  it("goes on in force when the run is carried on, and reaches the agents of its step alone", async () => {
    const journal = Journal.open("r");
    journal.write({ e: "advice", list });
    const run = await runSpur(ARGS, happy(), { journal });
    const hears = (text: string) => run.calls.filter(({ prompt }) => prompt.includes(`HOW TO GO ABOUT IT, from the chief of staff, learnt from the items before this one:\n- ${text}`)).map(({ label }) => label.split("-")[0]);
    expect(new Set(hears(READ.text))).toEqual(new Set(["verify"]));
    expect(new Set(hears("Ask for everything at once."))).toEqual(new Set(["lead"]));
  });

  it("is said again to an agent that goes on in its conversation", async () => {
    const journal = Journal.open("r");
    journal.write({ e: "advice", list: [{ ...list[0]!, step: "repair" }] });
    const problem = { title: "p", kind: "bug", where: "src/a.py:10", evidence: "$ a\nnan", expected: "E", pre_existing: false };
    const run = await runSpur({ ...ARGS, require_perf: false }, happy({ review: () => ({ summary: "", problems: [problem], suggestions: [] }), recheck: () => ({ status: "green", summary: "", problems: [], full_check: false }) }), { journal, conversations: true });
    expect(run.calls.find(({ label }) => label.startsWith("repair-"))!.opts.resume!.say).toContain(READ.text);
  });

  it("is asked of the chief with the profile before it, and what it may not be is said", async () => {
    const run = await runSpur(ARGS, happy({ chief: () => ({ summary: "s", findings: [], report: "r", advice: READ, why: "they read whole files" }) }));
    const asked = run.calls.find(({ label }) => label === "chief-1")!.prompt;
    expect(asked).toContain("WHERE THE TIME AND THE TOKENS WENT so far, by step");
    expect(asked).toContain("Never let it say what counts as a problem");
    expect(run.logs.some((line) => line.startsWith("chief: its advice is not taken: there is too little to compare it with"))).toBe(true);
  });

  it("wakes the chief when items are repaired again and again, or looking costs more than writing", () => {
    const calm = { now: 0, places: 10, used: Array(LOOKS).fill(9), waiting: 5, green: 0, greenFor: 0, leads: [], outcomes: [], files: {}, areas: [] };
    const keys = (more: object) => signalsOf({ ...calm, ...more }).map(({ key }) => key);
    expect(keys({ repairs: { a: 3, b: 2 }, read: { impl: { agents: 5, tokens: 9 }, repair: { agents: 5, tokens: 8 } } })).toEqual([]);
    expect(keys({ repairs: { a: 3, b: 5 } })).toEqual(["repairs"]);
    expect(keys({ read: { impl: { agents: 5, tokens: 9 }, repair: { agents: 5, tokens: 27 } } })).toEqual(["cost:repair"]);
    expect(keys({ read: { impl: { agents: 2, tokens: 9 }, repair: { agents: 5, tokens: 27 } } })).toEqual([]);
  });
});
