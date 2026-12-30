/** The lead of an area: gives out the work, checks the plan, answers questions, reads the reports, and says what is merged. */
import { describe, expect, it } from "@rstest/core";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { happy, ITEM, mattersOf, type Reply, runSpur } from "../spur-loop.ts";

const ARGS = { target: "T", optimize_rounds: 0, max_waves: 1, backends: ["cpu"] };
type Say = (matter: { id: string; kind: string; text: string }) => object | undefined;
/** `happy`, with a lead that says what `say` returns and lets the rest go on. */
const led = (say: Say, more: Parameters<typeof happy>[0] = {}, items: Parameters<typeof happy>[1] = [ITEM]): Reply => {
  const base = happy(more, items);
  return async (prompt, label) => {
    if (!label.startsWith("lead-")) return base(prompt, label);
    const usual = (base(prompt, label) as { rulings: { id: string }[] }).rulings;
    return { rulings: mattersOf(prompt).map((matter) => ({ ...usual.find(({ id }) => id === matter.id)!, ...say(matter) })) };
  };
};
const at = (run: Awaited<ReturnType<typeof runSpur>>, label: string) => run.calls.find((call) => call.label === label)!;

describe("the order of an item", () => {
  it("sends a clear change straight to the worker who writes it, with what the lead says", async () => {
    const run = await runSpur(ARGS, led(({ kind }) => (kind === "order" ? { theory: false, touches: ["src/a.c"], text: "refuse negative offsets in decode()" } : undefined)));
    expect(run.labels.some((label) => label.startsWith("research-"))).toBe(false);
    expect(at(run, "impl-df-mp2").prompt).toContain("THE LEAD ORDERS: refuse negative offsets in decode()");
    expect(at(run, "impl-df-mp2").prompt).not.toContain("undefined");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("is not asked for where the census said it", async () => {
    const run = await runSpur(ARGS, led(() => undefined, {}, [{ ...ITEM, theory: false, touches: ["a.c"] } as typeof ITEM]));
    expect(run.labels.filter((label) => /^(lead|research|impl)-/.test(label))).toEqual(["impl-df-mp2", "lead-t-1"]);
  });

  it("answers what is asked in the same moment in one turn, in the conversation of the census", async () => {
    const items = ["a", "b", "c"].map((slug) => ({ ...ITEM, slug }));
    const worker = { child: "thread-census", engine: "codex" };
    const journal = Journal.open("lead");
    const base = led(() => undefined, { deliver: (prompt) => ({ status: "ok", summary: "", merged: ["a", "b", "c"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items);
    const run = await runSpur({ ...ARGS, agents: 4 }, (prompt, label) => {
      if (label === "census-w1") journal.write({ e: "agent", key: label, worker });
      return base(prompt, label);
    }, { journal });
    expect(mattersOf(at(run, "lead-t-1").prompt).map(({ kind }) => kind)).toEqual(["order", "order", "order"]);
    expect(at(run, "lead-t-1").opts.resume).toMatchObject({ ...worker, say: expect.stringContaining("You are the LEAD") });
    expect(run.value.landed).toHaveLength(3);
  });

  it("waits for a prerequisite the lead names, and is not begun before", async () => {
    const items = ["base", "next"].map((slug) => ({ ...ITEM, slug }));
    const run = await runSpur({ ...ARGS, agents: 4, max_waves: 2 }, led(({ kind, text }) => (kind === "order" && text.startsWith("next") ? { waits_for: ["base"], text: "needs its interface" } : undefined), { deliver: (prompt) => ({ status: "ok", summary: "", merged: ["base", "next"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items));
    expect(run.value.landed).toEqual(["base", "next"]);
    expect(run.labels.indexOf("research-next")).toBeGreaterThan(run.labels.indexOf("verify-base"));
  });
});

describe("the budget of calls", () => {
  it("lets three items of 45 calls be written at once: a lead costs about one turn an item", async () => {
    const items = ["a", "b", "c"].map((slug) => ({ ...ITEM, slug, theory: false }));
    const run = await runSpur({ ...ARGS, agents: 6, max_agents: 45 }, led(() => undefined, { deliver: (prompt) => ({ status: "ok", summary: "", merged: ["a", "b", "c"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items));
    expect(run.value.landed).toHaveLength(3);
    expect(run.labels.indexOf("impl-c")).toBeLessThan(run.labels.indexOf("review-a"));
  });
});

describe("the plan", () => {
  it("is thought through again once when the lead sends it back, and its word goes to the writer", async () => {
    let seen = 0;
    const run = await runSpur(ARGS, led(({ kind }) => (kind === "plan" ? (seen++ === 0 ? { decision: "redo", text: "the pin does not test the acceptance" } : { text: "keep fit() as it is" }) : undefined)));
    expect(at(run, "research-df-mp2-2").prompt).toContain("SENT THE FIRST PLAN BACK: the pin does not test the acceptance");
    expect(at(run, "impl-df-mp2").prompt).toContain("THE LEAD ORDERS: keep fit() as it is");
    expect(run.labels.filter((label) => label.startsWith("research-"))).toHaveLength(2);
  });
});

describe("a question", () => {
  const asks = (more: object = {}) => ({ status: "blocked", summary: "half done", worktree_path: "/w/df", branch: "spur/df-mp2", question: { stuck: "two formats fit", options: "a or b", prefers: "a" }, ...more });

  it("is answered by the lead, and the worker goes on in its conversation", async () => {
    const journal = Journal.open("asks");
    const base = led(({ kind }) => (kind === "question" ? { text: "take b: files written so far use it" } : undefined));
    const run = await runSpur(ARGS, (prompt, label) => {
      if (label !== "impl-df-mp2") return base(prompt, label);
      journal.write({ e: "agent", key: "df-mp2/0/impl-df-mp2", worker: { child: "thread-impl", engine: "codex" } });
      return asks();
    }, { journal });
    const again = at(run, "impl-df-mp2-a1");
    expect(again.opts.resume).toMatchObject({ child: "thread-impl", say: expect.stringContaining("take b: files written so far use it") });
    // Another provider, or a conversation that is gone: a new agent has all it needs in the prompt.
    expect(again.prompt).toContain("take b: files written so far use it");
    expect(again.prompt).toContain("IMPLEMENT df-mp2");
    // The panel shows the question with its answer.
    expect(run.facts.rulings!.find(({ kind }) => kind === "question")).toMatchObject({ slug: "df-mp2", decision: "go_on", text: "take b: files written so far use it", asked: expect.any(String) });
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("does not cost a finished step its attempt when the lead cannot settle it: the one thing stays as it is", async () => {
    const giveUp = ({ kind }: { kind: string }) => (kind === "question" ? { decision: "give_up", text: "no tool can change that sentence" } : undefined);
    const base = led(giveUp);
    const stopped = (rest_done: boolean): Reply => (prompt, label) =>
      label === "impl-df-mp2" ? asks({ question: { stuck: "a sentence is out of date", options: "edit it or not", prefers: "edit it", rest_done } }) : base(prompt, label);
    const run = await runSpur(ARGS, stopped(true));
    expect(at(run, "impl-df-mp2-a1").prompt).toContain("leave this one thing as it is, say in your summary what is left and why");
    expect(run.logs.join("\n")).toContain("goes on without what its lead could not settle: a sentence is out of date");
    // It is judged like any other branch after that.
    expect(run.labels.some((label) => label.startsWith("verify-"))).toBe(true);
    expect(run.value.landed).toEqual(["df-mp2"]);
    // Where the work itself is not done, giving up ends the attempt as before.
    const half = await runSpur(ARGS, stopped(false));
    expect(half.labels).not.toContain("impl-df-mp2-a1");
    expect(half.value.landed).toEqual([]);
  });

  it("is put three times at most; then the chief decides", async () => {
    const run = await runSpur(ARGS, led(() => undefined, { impl: () => asks() }));
    expect(run.labels.filter((label) => /^impl-df-mp2/.test(label))).toEqual(["impl-df-mp2", "impl-df-mp2-a1", "impl-df-mp2-a2", "impl-df-mp2-a3"]);
    expect(run.labels).toContain("decide-df-mp2");
  });

  it("is not asked again when the run is carried on: the answer is in the journal", async () => {
    const journal = Journal.open("kept");
    const reply = led(({ kind }) => (kind === "question" ? { text: "take b" } : undefined), { "impl-df-mp2": () => asks() });
    const stop = new AbortController();
    await runSpur(ARGS, (prompt, label) => {
      if (label === "impl-df-mp2-a1") {
        stop.abort(new Error("cut off"));
        throw new Error("cut off");
      }
      return reply(prompt, label);
    }, { journal, signal: stop.signal }).catch(() => undefined);
    const run = await runSpur(ARGS, led(() => undefined), { journal });
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-df-mp2-a1"]);
    expect(at(run, "impl-df-mp2-a1").prompt).toContain("take b");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });
});

describe("the ledger", () => {
  it("is kept by the lead, in its own conversation", async () => {
    const journal = Journal.open("booking");
    const base = led(() => undefined);
    const run = await runSpur(ARGS, (prompt, label) => {
      if (label.startsWith("lead-")) journal.write({ e: "agent", key: label, worker: { child: "thread-lead", engine: "codex" } });
      return base(prompt, label);
    }, { journal });
    expect(at(run, "ledger-w1").opts.resume).toMatchObject({ child: "thread-lead", say: expect.stringContaining("LEDGER round 1") });
    expect(at(run, "ledger-w1").opts.readOnly).toBeUndefined();
  });
});

describe("a report", () => {
  const problem = (title: string) => ({ title, kind: "bug", where: "a.c:1", evidence: "ran it: 1 != 2", expected: "2", pre_existing: false });
  const review = () => ({ summary: "two problems", problems: [problem("odd electrons"), problem("empty input")], suggestions: [] });

  it("goes to the lead, who refuses a problem only with a reason; the rest is repaired its way", async () => {
    const run = await runSpur(ARGS, led(({ kind }) => (kind === "report" ? { text: "guard in one place", refused: [{ title: "empty input", why: "the parser refuses it" }, { title: "odd electrons", why: " " }] } : undefined), { review }));
    const { prompt } = at(run, "simplify-df-mp2");
    expect(prompt).toContain("odd electrons");
    expect(prompt).not.toContain('"title":"empty input"');
    expect(prompt).toContain("THE LEAD SAYS: guard in one place");
    // Whoever approves the merge sees what was refused, and it stays on record.
    const [merge] = run.calls.flatMap((call) => (call.label.startsWith("lead-") ? mattersOf(call.prompt) : [])).filter(({ kind }) => kind === "merge");
    expect(merge!.text).toContain('"empty input" was found and not repaired: the parser refuses it');
  });
});

describe("a fault that the target branch has too", () => {
  const old = { title: "null rows are read", kind: "bug", where: "a.c:9", evidence: "ran it: a null row decides", expected: "refused", pre_existing: true };
  const review = () => ({ summary: "one old defect", problems: [old], suggestions: [] });

  it("is repaired with the item where the lead takes it, before the branch is verified", async () => {
    const run = await runSpur(ARGS, led(({ kind }) => (kind === "report" ? { text: "same rule", take: [old.title] } : undefined), { review }));
    expect(at(run, "simplify-df-mp2").prompt).toContain(old.title);
    expect(run.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(at(run, "ledger-w1").prompt).not.toContain(old.title);
  });

  it("goes to the ledger where the lead leaves it", async () => {
    const run = await runSpur(ARGS, led(() => undefined, { review }));
    expect(at(run, "simplify-df-mp2").prompt).not.toContain(old.title);
    expect(at(run, "ledger-w1").prompt).toContain(old.title);
  });
});

describe("a merge", () => {
  it("is held until the lead accepts it: sent back, the item goes on with its words", async () => {
    let seen = 0;
    const run = await runSpur(ARGS, led(({ kind }) => (kind === "merge" && seen++ === 0 ? { decision: "go_on", text: "the page says nothing about odd electrons" } : undefined)));
    // Its author does what the lead asks and only that is checked: nothing else of the attempt is done again.
    const from = run.labels.indexOf("repair-df-mp2-1-lead");
    expect(run.labels.slice(from).filter((label) => label.includes("df-mp2"))).toEqual(["repair-df-mp2-1-lead", "recheck-df-mp2"]);
    expect(run.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    expect(run.calls[from]!.prompt).toContain("sent it back: the page says nothing about odd electrons");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("does not happen where no lead answers: that is decided, and nothing is merged by silence", async () => {
    const base = happy();
    const run = await runSpur(ARGS, (prompt, label) => (label.startsWith("lead-") && prompt.includes("(merge)") ? { rulings: [] } : base(prompt, label)));
    expect(run.labels.some((label) => label.startsWith("deliver-"))).toBe(false);
    expect(run.value.landed).toEqual([]);
    expect(at(run, "decide-df-mp2").prompt).toContain("nobody approved its merge");
  });
});
