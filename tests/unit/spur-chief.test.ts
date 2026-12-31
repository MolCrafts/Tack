/** The chief of staff: what wakes it, the levers it pulls, and what it reports. */
import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { type Look, LOOKS, signalsOf } from "../../packages/spur/src/loop/signals.ts";
import { happy, ITEM, mattersOf, type Reply, runSpur } from "../spur-loop.ts";

const ARGS = { target: "T", optimize_rounds: 0, max_waves: 1, backends: ["cpu"] };
const calm: Look = { now: 0, places: 10, used: Array(LOOKS).fill(9), waiting: 5, green: 0, greenFor: 0, leads: [], outcomes: [], files: {}, areas: [] };
const keys = (more: Partial<Look>) => signalsOf({ ...calm, ...more }).map(({ key }) => key);
const gives = (steering: object) => () => ({ summary: "s", findings: [], report: "", ...steering });
const all = (slugs: string[]) => ({ deliver: (prompt: string) => ({ status: "ok", summary: "", merged: slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) });

describe("signals", () => {
  it("are none while the run goes well", () => {
    expect(keys({})).toEqual([]);
    // Empty places without work for them, a short time, a few merges under way: nothing for the chief.
    expect(keys({ used: Array(LOOKS).fill(1), waiting: 0 })).toEqual([]);
    expect(keys({ used: [0, 0] })).toEqual([]);
    expect(keys({ green: 2, greenFor: 5, redFor: 10, outcomes: ["blocked", "blocked"] })).toEqual([]);
  });

  it("name what stands still, each cause by its own key", () => {
    expect(keys({ used: Array(LOOKS).fill(4) })).toEqual(["idle"]);
    expect(keys({ green: 1, greenFor: 40 })).toEqual(["merge"]);
    expect(keys({ green: 6 })).toEqual(["merge"]);
    expect(keys({ leads: [{ area: "A", matters: 3, forMin: 20 }, { area: "B", matters: 1, forMin: 2 }] })).toEqual(["lead:A"]);
    expect(keys({ redFor: 31 })).toEqual(["red"]);
    expect(keys({ outcomes: ["merged", "in_progress", "in_progress", "merged", "blocked", "merged"] })).toEqual(["rework"]);
    expect(keys({ files: { "src/a.c": 3, "src/b.c": 2 } })).toEqual(["file:src/a.c"]);
    expect(keys({ areas: [{ id: "A", open: 1, merged: 4 }, { id: "B", open: 2, merged: 0 }, { id: "C", open: 0, merged: 0 }] })).toEqual(["area:B"]);
  });
});

describe("what wakes the chief", () => {
  afterEach(() => void rs.useRealTimers());
  /** A run whose lead does not answer before the chief has looked, on a clock the test moves. */
  const stuck = async (args: object, minutes: number) => {
    rs.useFakeTimers({ toFake: ["setInterval", "clearInterval", "Date"] });
    let free: () => void = () => undefined;
    const looked = new Promise<void>((resolve) => (free = resolve));
    let asked: () => void = () => undefined;
    const waits = new Promise<void>((resolve) => (asked = resolve));
    const base = happy();
    const run = runSpur({ ...ARGS, ...args }, async (prompt, label) => {
      if (label === "lead-t-1") {
        asked();
        await looked;
      }
      if (label === "chief-1") free();
      return base(prompt, label);
    });
    await waits;
    await rs.advanceTimersByTimeAsync(minutes * 60_000);
    return run;
  };

  it("is a signal, once, while the run goes on", async () => {
    const run = await stuck({ chief_every: 0 }, 17);
    expect(run.logs.filter((line) => line.startsWith("to the chief: "))).toEqual(["to the chief: 1 matters wait for the lead of t, the first for 15 minutes"]);
    const first = run.calls.find(({ label }) => label === "chief-1")!;
    expect(first.prompt).toContain("SIGNALS, measured by Tack: 1 matters wait for the lead of t");
    expect(first.prompt).toContain("Leave report empty: none is due.");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("is the time of a report", async () => {
    const run = await stuck({ chief_every: 5 }, 6);
    expect(run.calls.find(({ label }) => label === "chief-1")!.prompt).toContain("REPORT: write in report");
    expect(run.logs.some((line) => line.startsWith("to the chief: "))).toBe(false);
    // One when it was due, one at the end.
    expect(run.facts.reports).toHaveLength(2);
  });
});

describe("the chief", () => {
  it("reports at the end, in the result, the facts and the log", async () => {
    const base = happy({ chief: gives({ report: "one feature is in" }) });
    const run = await runSpur(ARGS, base);
    expect(run.value).toMatchObject({ landed: ["df-mp2"], report: "one feature is in" });
    expect(run.facts.reports).toMatchObject([{ text: "one feature is in" }]);
    expect(run.logs).toContain("REPORT: one feature is in");
    const asked = run.calls.find(({ label }) => label === "chief-1")!;
    expect(asked.prompt).toContain("You are the CHIEF OF STAFF");
    expect(asked.prompt).toContain("REPORT: write in report");
    expect(asked.opts.phase).toBe("Chief");
    expect(asked.prompt).toContain("as a proposal, for a person to decide");
    expect(asked.opts.schema.properties).not.toHaveProperty("change");
    expect(asked.opts.cwd).toBeUndefined();
  });

  it("puts an item first, and divides the places by the shares it sets", async () => {
    const journal = Journal.open("chief");
    journal.write({ e: "chief", upto: 0, covered: 0, shares: { B: 3 }, first: ["a3"], holdNew: false, words: [] });
    const items = [["a1", "A"], ["a2", "A"], ["a3", "A"], ["b1", "B"], ["b2", "B"]].map(([slug, area]) => ({ ...ITEM, slug: slug!, area: area! }));
    const run = await runSpur({ ...ARGS, areas: ["A", "B"], agents: 3, research_ahead: 3 }, happy(all(items.map(({ slug }) => slug)), items), { journal });
    const begun = run.logs.filter((line) => line.startsWith("writing ")).map((line) => line.split(/[ :]/)[1]);
    expect(begun[0]).toBe("a3");
    expect(begun.indexOf("b2")).toBeLessThan(begun.indexOf("a2"));
    expect(run.value.landed).toHaveLength(5);
  });

  it("adds an item of its own while the run goes on, and none once it winds down", async () => {
    const fix = { ...ITEM, slug: "split-a", title: "Split a.c", theory: false };
    const steer = gives({ items: [fix], findings: [] });
    const on = await runSpur({ ...ARGS, max_waves: 3 }, happy({ chief: steer, ...all(["df-mp2", "split-a"]) }));
    expect(on.value.landed).toEqual(["df-mp2", "split-a"]);
    const over = await runSpur(ARGS, happy({ chief: steer }));
    expect(over.value.landed).toEqual(["df-mp2"]);
  });

  it("gives a part of an area a lead of its own, who hears what it has to say; a run that is carried on keeps both", async () => {
    const items = ["a1", "a2"].map((slug) => ({ ...ITEM, slug, area: "A" }));
    const journal = Journal.open("areas");
    let census = 0;
    const base = happy({ ...all(["a1", "a2", "n1"]), chief: gives({ areas: [{ id: "N", name: "the new part", from: "A", items: [] }], words: [{ area: "N", text: "A owns the file format" }, { area: "gone", text: "x" }] }) });
    const reply: Reply = (prompt, label) => (label.startsWith("census") ? { summary: "", gaps_remaining: census === 0 ? 3 : 0, items: census++ === 0 ? items : census === 2 ? [{ ...ITEM, slug: "n1", area: "N" }] : [] } : base(prompt, label));
    const run = await runSpur({ ...ARGS, areas: ["A"], agents: 2, max_waves: 3 }, reply, { journal });
    expect(run.value.landed.sort()).toEqual(["a1", "a2", "n1"]);
    expect(JSON.stringify(run.calls.find(({ label }) => label === "census-w2")!.opts.schema)).toContain('"enum":["A","N"]');
    const lead = run.calls.find(({ label }) => label === "lead-N-1")!;
    expect(lead.prompt).toContain("THE CHIEF OF STAFF SAYS, and it holds from now on: A owns the file format");
    expect(mattersOf(lead.prompt)[0]!.kind).toBe("order");
    expect(run.facts.areas.map(({ id }) => id)).toEqual(["A", "N"]);
    expect(journal.past().areas).toEqual([{ id: "N", name: "the new part", from: "A", slugs: [] }]);
  });

  it("keeps new items back when the run is carried on, until what was begun is through", async () => {
    const journal = Journal.open("held");
    journal.write({ e: "chief", upto: 0, covered: 0, shares: {}, first: [], holdNew: true, words: [] });
    const items = [{ ...ITEM, slug: "new" }, { ...ITEM, slug: "old", continue_branch: "spur/old" }];
    const run = await runSpur({ ...ARGS, agents: 4 }, happy(all(["new", "old"]), items), { journal });
    expect(run.value.landed).toEqual(["old", "new"]);
    expect(run.labels.indexOf("verify-old")).toBeLessThan(run.labels.findIndex((label) => label.endsWith("-new")));
  });

  it("may hold new items back, but not for ever: they begin again when nothing else is left", async () => {
    const journal = Journal.open("hold");
    journal.write({ e: "chief", upto: 0, covered: 0, shares: {}, first: [], holdNew: true, words: [] });
    const run = await runSpur(ARGS, happy(), { journal });
    expect(run.logs).toContain("nothing that was begun is left: new items begin again");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("names in its report what was merged although something was held against it", async () => {
    const fault = { title: "odd electrons", kind: "bug", where: "a.c:1", evidence: "ran it: 1 != 2", expected: "2", pre_existing: false };
    const base = happy({ review: () => ({ summary: "", suggestions: [], problems: [fault] }), chief: gives({ report: "done" }) });
    const run = await runSpur(ARGS, (prompt, label) => (label.startsWith("lead-") ? { rulings: mattersOf(prompt).map(({ id, kind }) => ({ id, decision: kind === "merge" ? "accept" : "go_on", text: "closed shells only", ...(kind === "report" && { refused: [{ title: fault.title, why: "the parser refuses them" }] }) })) } : base(prompt, label)));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.value.report).toMatch(/^done\nMerged although something was held against it: df-mp2: .*the parser refuses them.*merged all the same: closed shells only/s);
  });

  it("names what it did in the report, also what it did at an earlier look and no longer remembers", async () => {
    const journal = Journal.open("told");
    journal.write({ e: "chief", upto: 0, covered: 0, shares: {}, first: [], holdNew: false, words: [], decided: ["new items begin again. Why: two of three places stood empty"] });
    const run = await runSpur({ ...ARGS, areas: ["A"] }, happy({ chief: gives({ report: "I changed nothing.", why: "one area carries the goal", shares: [{ area: "A", share: 2 }] }) }, [{ ...ITEM, area: "A" }]), { journal });
    expect(run.calls.find(({ label }) => label === "chief-1")!.prompt).toContain("YOU DECIDED, and no report has told it yet: new items begin again");
    expect(run.value.report).toContain("- new items begin again. Why: two of three places stood empty");
    expect(run.value.report).toContain("- places among the areas: A 2. Why: one area carries the goal");
    expect(journal.past().chief!.decided).toBeUndefined();
  });

  it("does not stop the run when it gives no answer", async () => {
    const run = await runSpur(ARGS, happy({ chief: () => null }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.facts.reports).toBeUndefined();
  });

  it("decides what no lead settles, in the same conversation", async () => {
    const journal = Journal.open("decides");
    const worker = { child: "thread-chief", engine: "codex" };
    journal.write({ e: "agent", key: "chief-1", worker });
    const base = happy({ decide: () => ({ decision: "give_up", reason: "r", text: "t" }) });
    const run = await runSpur(ARGS, (prompt, label) => (label.startsWith("lead-") ? { rulings: mattersOf(prompt).map(({ id, kind }) => ({ id, decision: kind === "merge" ? "give_up" : "go_on", text: "no" })) } : base(prompt, label)), { journal });
    const asked = run.calls.find(({ label }) => label === "decide-df-mp2")!;
    expect(asked.opts.resume).toMatchObject({ ...worker, say: expect.stringContaining("DECIDE df-mp2") });
  });
});
