/** What an item cannot settle by itself is decided by an agent that had no part in it; no person is asked. */
import { describe, expect, it } from "@rstest/core";
import { happy, ITEM, type Reply, runSpur } from "../spur-loop.ts";

const RUN = { optimize_rounds: 0, max_waves: 1, max_item_attempts: 2, agents: 2 };
const merged = (prompt: string) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"([^"]+)"/g)].map(([, slug]) => slug!), failed: [] });
const at = (label: string) => ({ branch: `spur/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` });
const items = (...all: (Partial<typeof ITEM> & { slug: string; after?: string[]; closes?: string[] })[]) => all.map((one) => ({ ...ITEM, ...one }));

describe("deciding", () => {
  it("starts an item that needed a decision before it had a branch with that decision, and asks its research no more", async () => {
    const run = await runSpur(RUN, happy({
      research: () => ({ status: "ok", algorithm: "a", oracle_files: "f", plan: "A or B", waits_for: ["owner"] }),
      decide: () => ({ decision: "go_on", text: "use approach B" }),
    }));
    expect(run.labels.filter((label) => /^(research|decide|impl)-/.test(label))).toEqual(["research-df-mp2", "decide-df-mp2", "impl-df-mp2"]);
    const impl = run.calls.find(({ label }) => label === "impl-df-mp2")!.prompt;
    expect(impl).toContain("IMPLEMENT df-mp2");
    expect(impl).toContain("DECISION: use approach B");
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.facts.items["df-mp2"]).toMatchObject({ state: "merged", asks: false, decision: "use approach B" });
  });

  it("reads an item again whose research could not go on without the decision", async () => {
    const run = await runSpur(RUN, happy({
      research: (prompt) => (prompt.includes("DECISION: ") ? { status: "ok", algorithm: "a", oracle_files: "f", plan: "p" } : { status: "blocked", algorithm: "", oracle_files: "", plan: "A or B", waits_for: ["owner"] }),
      decide: () => ({ decision: "go_on", text: "B" }),
    }));
    expect(run.labels.filter((label) => label.startsWith("research-"))).toHaveLength(2);
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("asks an agent that reads only, and tells it what there is to decide", async () => {
    const run = await runSpur(RUN, happy({ impl: () => ({ status: "blocked", summary: "public name undecided", waits_for: ["owner"], ...at("impl-df-mp2") }) }));
    const [call] = run.calls.filter(({ label }) => label === "decide-df-mp2");
    expect(call!.opts).toMatchObject({ phase: "Decide", item: "df-mp2", readOnly: true });
    expect(call!.prompt).toContain("WHAT IS TO BE DECIDED: implement: public name undecided");
    expect(call!.prompt).toContain("spur/df-mp2 in /w/df-mp2");
    expect(run.value).toMatchObject({ landed: [], handed_over: [], blocked: [{ why: "implement: public name undecided (given up: not worth another attempt)" }] });
  });

  it("does not decide about one item for ever", async () => {
    const run = await runSpur({ ...RUN, max_item_attempts: 3 }, happy({ impl: () => ({ status: "blocked", summary: "name undecided", waits_for: ["owner"], ...at("impl-df-mp2") }), decide: () => ({ decision: "go_on", text: "call it mp2" }) }));
    expect(run.labels.filter((label) => label === "decide-df-mp2")).toHaveLength(3);
    expect(run.value.blocked).toMatchObject([{ slug: "df-mp2" }]);
  });

  it("merges verified work that something was held against where that is accepted, and says so", async () => {
    const run = await runSpur(RUN, happy({
      verify: () => ({ ...(happy()("", "verify-df-mp2") as object), irreversible: "rewrites the checkpoint format" }),
      decide: () => ({ decision: "accept", text: "the acceptance asks for the new format" }),
    }));
    expect(run.calls.find(({ label }) => label === "decide-df-mp2")!.opts.schema).toMatchObject({ properties: { decision: { enum: ["go_on", "accept", "give_up"] } } });
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(1);
    expect(run.value).toMatchObject({ landed: ["df-mp2"], blocked: [], handed_over: [], unfinished: [], audit: [{ slug: "df-mp2", decision: "the acceptance asks for the new format" }] });
  });

  const chain = (decision: object, more: Record<string, (prompt: string) => unknown> = {}): Reply => {
    const base = happy({ deliver: merged, decide: () => decision, ...more }, items({ slug: "base" }, { slug: "next", after: ["base"] }, { slug: "last", after: ["next"] }));
    return (prompt, label) => (label === "impl-base" ? { status: "red", summary: "cannot build", ...at(label) } : label.startsWith("impl-") ? { status: "green", summary: "", ...at(label) } : base(prompt, label));
  };

  it("goes on without a prerequisite that ended, and only what waits for it directly is decided", async () => {
    const run = await runSpur({ ...RUN, max_item_attempts: 1 }, chain({ decision: "go_on", text: "use the slow integrals" }));
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual(["decide-next"]);
    expect(run.calls.find(({ label }) => label === "decide-next")!.prompt).toContain("prerequisite base ended as blocked (implement: cannot build)");
    expect(run.value).toMatchObject({ landed: ["next", "last"], blocked: [{ slug: "base" }], unfinished: [] });
    expect(run.facts.items.next!.after).toEqual([]);
  });

  it("does not wait again for the prerequisite it goes on without", async () => {
    const run = await runSpur({ ...RUN, max_item_attempts: 1 }, chain({ decision: "go_on", text: "use the slow integrals" }, { "research-next": () => ({ status: "ok", algorithm: "a", oracle_files: "f", plan: "p", waits_for: ["base"] }) }));
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual(["decide-next"]);
    expect(run.value.landed).toEqual(["next", "last"]);
  });

  it("gives up what waits for an item that was given up, one after the other", async () => {
    const run = await runSpur({ ...RUN, max_item_attempts: 1 }, chain({ decision: "give_up", text: "nothing without it" }));
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual(["decide-next", "decide-last"]);
    expect(run.value.blocked.map(({ slug }) => slug)).toEqual(["base", "next", "last"]);
  });

  it("decides in which order items go that wait for each other", async () => {
    const base = happy({ deliver: merged, decide: () => ({ decision: "go_on", text: "a first" }) }, items({ slug: "a", after: ["b"] }, { slug: "b", after: ["a"] }));
    const run = await runSpur(RUN, (prompt, label) => (label.startsWith("impl-") ? { status: "green", summary: "", ...at(label) } : base(prompt, label)));
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual(["decide-b"]);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
  });

  it("takes up what an earlier run left to a person", async () => {
    const run = await runSpur(RUN, happy());
    expect(run.calls.find(({ label }) => label === "census-w1")!.prompt).toContain("entries under ## handed_over are verified work an earlier run held back, and nobody else takes them up");
  });

  it("skips an item whose prerequisite nobody brings, and the next census brings that in before all else", async () => {
    let census = 0;
    const base = happy({
      deliver: merged,
      census: () => ({ gaps_remaining: 5, summary: "", items: (census += 1) === 1 ? items({ slug: "q", after: ["t"] }, { slug: "r", after: ["t"] }, { slug: "s", after: ["u"] }, { slug: "x" }) : items({ slug: "y" }, { slug: "v", closes: ["u"] }, { slug: "t" }) }),
    });
    const run = await runSpur({ ...RUN, agents: 1, research_ahead: 1, max_waves: 2 }, (prompt, label) => (label.startsWith("impl-") ? { status: "green", summary: "", ...at(label) } : base(prompt, label)));
    expect(run.logs).toContain("census w1: skipped until a census brings what they build on: q, r (no t); s (no u)");
    const asked = run.calls.find(({ label }) => label === "census-w2")!.prompt;
    expect(asked).toContain("MISSING PREREQUISITES, the one that holds up the most first: t (q, r wait for it); u (s waits for it).");
    // What was skipped took no agent before its prerequisite was merged.
    const wrote = run.labels.filter((label) => label.startsWith("impl-")).map((label) => label.slice(5));
    expect(wrote.slice(0, 2)).toEqual(["x", "t"]);
    expect(wrote.indexOf("s")).toBeGreaterThan(wrote.indexOf("v"));
    expect([...run.value.landed].sort()).toEqual(expect.arrayContaining(["q", "r", "s", "t", "v", "x"]));
    expect(run.value).not.toHaveProperty("skipped");
  });

  it("names at the end what was skipped and for what, and has the ledger keep it", async () => {
    const base = happy({ deliver: merged }, items({ slug: "q", after: ["t"] }, { slug: "x" }));
    const run = await runSpur({ ...RUN, max_waves: 1 }, (prompt, label) => (label.startsWith("impl-") ? { status: "green", summary: "", ...at(label) } : base(prompt, label)));
    expect(run.value).toMatchObject({ landed: ["x"], skipped: [{ slug: "q", after: ["t"] }], unfinished: [{ slug: "q", attempt: 0 }] });
    expect(run.calls.find(({ label }) => label.startsWith("ledger-"))!.prompt).toContain('keep each of [{"slug":"q","after":["t"]}] under ## pending, marked (after: …)');
  });

  it("stops an author before it writes when a prerequisite is missing, at the cost of no attempt", async () => {
    let census = 0;
    const base = happy({ deliver: merged, census: () => ({ gaps_remaining: 5, summary: "", items: items({ slug: (census += 1) === 1 ? "q" : "t" }) }) });
    let asked = 0;
    const run = await runSpur({ ...RUN, max_waves: 2, max_item_attempts: 1 }, (prompt, label) => {
      if (label === "impl-q" && (asked += 1) === 1) return { status: "blocked", summary: "there is no t", waits_for: ["t"] };
      return label.startsWith("impl-") ? { status: "green", summary: "", ...at(label) } : base(prompt, label);
    });
    expect(run.logs).toContain("q: parked before a line was written until t");
    expect(run.calls.find(({ label }) => label === "impl-q")!.prompt).toContain("LOOK FIRST, before you create or write anything");
    expect(run.calls.filter(({ label }) => label === "impl-q").map(({ prompt }) => prompt.includes("CONTINUE"))).toEqual([false, false]);
    expect(run.value.landed).toEqual(["t", "q"]);
  });

  it("keeps an item set aside when nobody decides", async () => {
    const run = await runSpur(RUN, happy({ impl: () => ({ status: "blocked", summary: "name undecided", waits_for: ["owner"], ...at("impl-df-mp2") }), decide: () => null }));
    expect(run.value).toMatchObject({ blocked: [], unfinished: [{ slug: "df-mp2" }] });
    expect(run.facts.items["df-mp2"]).toMatchObject({ state: "parked", asks: true });
  });
});
