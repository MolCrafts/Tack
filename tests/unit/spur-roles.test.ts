/** The five roles: who is asked what, how often, and that nobody does more than an item needs. */
import { describe, expect, it } from "@rstest/core";
import { workerPrompt } from "../../packages/spur/src/core/prompt.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { happy, ITEM, mattersOf, type Reply, REVIEWED, runSpur } from "../spur-loop.ts";

type Run = Awaited<ReturnType<typeof runSpur>>;
const ONE = { target: "app", max_waves: 1, agents: 4, backends: ["cpu"] };
const PLAIN = { ...ITEM, benchmark: "", backends: ["cpu"] };
const problem = (title: string, kind = "broken") => ({ title, kind, where: "a.py:3", evidence: "pytest -k a: 1 failed", expected: "it passes", test: "pytest -k odd_electrons" });
const found = (...titles: string[]) => ({ ...REVIEWED, problems: titles.map((title) => problem(title)) });
const at = (run: Run, label: string) => run.calls.find((call) => call.label === label)!;
const of = (run: Run, slug = "df-mp2") => run.labels.filter((label) => label.includes(slug));
const matters = (run: Run, kind?: string) => run.calls.filter(({ label }) => label.startsWith("lead-")).flatMap(({ prompt }) => mattersOf(prompt)).filter((one) => kind === undefined || one.kind === kind);

type Say = (matter: { id: string; kind: string; text: string }) => object | undefined;
/** `happy`, with every branch under its own name, merged where it is asked for, and a lead that says what `say` returns. */
const team = (say: Say = () => undefined, more: Parameters<typeof happy>[0] = {}, items: object[] = [PLAIN]): Reply => {
  const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: [...prompt.matchAll(/"slug":"([^"]+)"/g)].map(([, slug]) => slug!), failed: [] }), ...more, impl: more.impl ?? (() => ({ status: "green", summary: "" })) }, items as Parameters<typeof happy>[1]);
  return async (prompt, label) => {
    const answer = await base(prompt, label);
    if (label.startsWith("impl-") && (answer as { status?: string } | null)?.status !== undefined) return { ...tree(label.slice(5)), ...(answer as object) };
    if (!label.startsWith("lead-")) return answer;
    const usual = (answer as { rulings: { id: string }[] }).rulings;
    return { rulings: mattersOf(prompt).map((matter) => ({ ...usual.find(({ id }) => id === matter.id)!, ...say(matter) })) };
  };
};
const tree = (slug: string) => ({ worktree_path: `/w/${slug}`, branch: `spur/${slug}` });

describe("an item", () => {
  it("takes a census, its lead, one worker and one reviewer, and nobody else", async () => {
    const run = await runSpur(ONE, team(), { conversations: true });
    expect(run.labels).toEqual(["census-w1", "lead-app-1", "impl-df-mp2", "review-df-mp2", "lead-app-2", "deliver-w1"]);
    expect(run.value).toMatchObject({ landed: ["df-mp2"], blocked: [], report: "- merged df-mp2: sound" });
    // The lead goes on in the conversation of the census, so four agents did all of it.
    expect(at(run, "lead-app-1").opts.resume).toMatchObject({ child: "census-w1", say: expect.stringContaining("You LEAD the area") });
    expect(at(run, "lead-app-2").opts.resume?.child).toBe("census-w1");
    // What it is, it was told once.
    expect(at(run, "lead-app-2").opts.resume?.say).not.toContain("You LEAD the area");
  });

  it("is handed over by its lead, in one turn for all that begin together", async () => {
    const items = [PLAIN, { ...PLAIN, slug: "route" }, { ...PLAIN, slug: "done-before" }];
    const run = await runSpur(ONE, team(({ kind, id }) => (kind !== "claim" ? undefined : id.startsWith("df-mp2") ? { effort: "xhigh", text: "keep fit() as it is" } : id.startsWith("done") ? { decision: "give_up", text: "it is there" } : { effort: "medium" }), {}, items));
    expect(mattersOf(at(run, "lead-app-1").prompt).map(({ kind }) => kind)).toEqual(["claim", "claim", "claim"]);
    expect(at(run, "impl-df-mp2").prompt).toContain("YOUR LEAD SAYS: keep fit() as it is");
    expect(at(run, "impl-route").prompt).not.toMatch(/YOUR LEAD SAYS/);
    expect(run.labels).not.toContain("impl-done-before");
    expect(run.value).toMatchObject({ landed: ["df-mp2", "route"], blocked: [{ slug: "done-before", why: "its lead did not take it on: it is there" }] });
  });

  it("is split by its lead into parts for other workers, once, and does what they leave", async () => {
    const parts = [{ slug: "parse", title: "parse it", acceptance: "reads it", after: [] }, { slug: "fit", title: "fit it", acceptance: "fits", after: ["parse"] }];
    const run = await runSpur(ONE, team(({ kind, id }) => (kind === "claim" && id.startsWith("df-mp2") ? { parts } : undefined)));
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-parse", "impl-fit", "impl-df-mp2"]);
    expect(run.value.landed).toEqual(["parse", "fit", "df-mp2"]);
    expect(matters(run, "claim")).toHaveLength(3);
  });

  it("gives the worker the effort its lead names, unless the person said one", async () => {
    const say: Say = ({ kind }) => (kind === "claim" ? { effort: "xhigh" } : undefined);
    const efforts = (run: Run) => ["impl-df-mp2", "review-df-mp2"].map((label) => at(run, label).opts.effort);
    expect(efforts(await runSpur({ ...ONE, effort: undefined }, team(say)))).toEqual(["xhigh", undefined]);
    expect(efforts(await runSpur({ ...ONE, effort: { code: "medium" } }, team(say)))).not.toContain("xhigh");
  });

  it("speaks of speed only where one is asked for", async () => {
    const said = async (args: object, item: object = PLAIN) => {
      const run = await runSpur({ ...ONE, ...args }, team(undefined, {}, [item]));
      return ["impl-df-mp2", "review-df-mp2"].map((label) => at(run, label).prompt.includes("TIMING:"));
    };
    expect(await said({})).toEqual([false, false]);
    expect(await said({ oracle: "pyscf" })).toEqual([true, true]);
    expect(await said({}, { ...PLAIN, kind: "perf" })).toEqual([true, true]);
    expect(await said({ oracle: "pyscf", require_perf: false })).toEqual([false, false]);
  });
});

describe("worker and reviewer", () => {
  it("settle what holds the branch up between them, each in its own conversation, and the lead hears of it at the merge", async () => {
    const answers = [found("odd electrons"), REVIEWED];
    const run = await runSpur(ONE, team(undefined, { review: () => answers.shift(), repair: () => ({ status: "green", summary: "guarded" }) }), { conversations: true });
    expect(of(run)).toEqual(["impl-df-mp2", "review-df-mp2", "repair-df-mp2-r1", "review-df-mp2-r1"]);
    expect(at(run, "repair-df-mp2-r1").opts.resume).toMatchObject({ child: "impl-df-mp2", say: expect.stringContaining("odd electrons") });
    expect(at(run, "review-df-mp2-r1").opts.resume).toMatchObject({ child: "review-df-mp2", say: expect.stringContaining("The worker answers: guarded") });
    expect(matters(run).map(({ kind }) => kind)).toEqual(["claim", "merge"]);
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("have two rounds; then the lead names another way, takes it as it is, or gives it up", async () => {
    const stubborn = (say: Say) => runSpur({ ...ONE, max_item_attempts: 2 }, team((matter) => (matter.kind === "stuck" ? say(matter) : undefined), { review: () => found("odd electrons") }), { conversations: true });
    const given = await stubborn(() => ({ decision: "give_up", text: "not now" }));
    expect(of(given)).toHaveLength(6);
    expect(given.value).toMatchObject({ landed: [], blocked: [{ why: expect.stringContaining("given up: not now") }] });
    expect(matters(given, "stuck")[0]!.text).toContain("odd electrons");

    const taken = await stubborn(() => ({ decision: "accept", text: "nobody has odd electrons here" }));
    expect(taken.value).toMatchObject({ landed: ["df-mp2"], report: expect.stringContaining("held against") });

    const anew = await stubborn(() => ({ decision: "go_on", text: "refuse them in the parser" }));
    const second = anew.calls.filter(({ label }) => label === "impl-df-mp2")[1]!;
    expect(second.opts.resume).toMatchObject({ child: "impl-df-mp2", say: expect.stringContaining("refuse them in the parser") });
    // The last attempt is over whatever its lead says.
    expect(anew.value).toMatchObject({ landed: [], blocked: [{ slug: "df-mp2" }] });
  });

  it("stay on one cluster, where the build of the item is", async () => {
    const load = { a: { running: 0, queued: 0, open: true }, b: { running: 40, queued: 0, open: true } };
    const run = await runSpur({ ...ONE, compute: { clusters: ["a", "b"] } }, team(undefined, {
      impl: () => {
        [load.a.running, load.b.running] = [40, 0];
        return { status: "green", summary: "", ...tree("df-mp2") };
      },
    }), { clusterLoad: async () => load });
    for (const label of ["impl-df-mp2", "review-df-mp2"]) expect(at(run, label).prompt).toContain("[cluster=a,");
  });

  it("do not work on what is no more than a remark, or has no evidence", async () => {
    const review = () => ({ ...REVIEWED, problems: [{ ...problem("I think it is slow"), evidence: "" }], suggestions: [{ title: "a better name", where: "a.py:9", change: "rename it" }] });
    const run = await runSpur(ONE, team(undefined, { review }));
    expect(of(run)).toEqual(["impl-df-mp2", "review-df-mp2"]);
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("repair a speed that was missed, and take the times again where they do not compare", async () => {
    const timed = (cpu: number, threads = 8) => ({ ...REVIEWED, backends: [{ ...REVIEWED.backends[0], t_s: cpu, threads }] });
    const go = async (...answers: object[]) => of(await runSpur({ ...ONE, oracle: "pyscf" }, team(undefined, { review: () => (answers.length > 1 ? answers.shift() : answers[0]) })));
    expect(await go(timed(4))).toEqual(["impl-df-mp2", "review-df-mp2"]);
    expect(await go(timed(40), timed(4))).toEqual(["impl-df-mp2", "review-df-mp2", "repair-df-mp2-r1", "review-df-mp2-r1"]);
    expect(await go(timed(4, 1), timed(4))).toEqual(["impl-df-mp2", "review-df-mp2", "review-df-mp2-r1"]);
  });

  it("say nothing of backends where the CPU is the only one, and a green review passes without", async () => {
    const { backends: _, ...review } = REVIEWED;
    const run = await runSpur(ONE, team(undefined, { review: () => review }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(of(run)).toEqual(["impl-df-mp2", "review-df-mp2"]);
    const asked = (one: Awaited<ReturnType<typeof runSpur>>) => at(one, "review-df-mp2").opts.schema.properties as { backends?: { items: { properties: { backend: object } } } };
    expect(asked(run).backends).toBeUndefined();
    const both = await runSpur({ ...ONE, backends: ["cpu", "cuda"] }, team(undefined, {}, [{ ...PLAIN, backends: ["cpu", "cuda"] }]));
    expect(asked(both).backends!.items.properties.backend).toMatchObject({ enum: ["cpu", "cuda"] });
  });

  it("are not merged on a failed test, a red review that names nothing, or no answer, whatever the lead says; a problem that was shown is the lead's to weigh", async () => {
    const landed = async (answer: object | null) => (await runSpur({ ...ONE, max_item_attempts: 2 }, team(({ kind }) => (kind === "stuck" ? { decision: "accept", text: "good enough" } : undefined), { review: () => answer }))).value.landed;
    for (const answer of [{ ...REVIEWED, status: "red" }, { ...found("odd electrons"), status: "red", tests_ok: false }, null]) expect(await landed(answer)).toEqual([]);
    expect(await landed({ ...found("odd electrons"), status: "red" })).toEqual(["df-mp2"]);
  });
});

describe("a question", () => {
  const asks = { status: "blocked", summary: "half done", ...tree("df-mp2"), question: { stuck: "two formats fit", options: "a or b", prefers: "a" } };

  it("is answered by the lead, and the worker goes on in its conversation", async () => {
    const run = await runSpur(ONE, team(({ kind }) => (kind === "question" ? { text: "take b" } : undefined), { "impl-df-mp2-a1": () => ({ status: "green", summary: "", ...tree("df-mp2") }), impl: () => asks }), { conversations: true });
    expect(at(run, "impl-df-mp2-a1").opts.resume).toMatchObject({ child: "impl-df-mp2", say: expect.stringContaining("YOUR LEAD ANSWERS: take b") });
    // A conversation that is gone: a new agent has all it needs in the prompt.
    expect(at(run, "impl-df-mp2-a1").prompt).toMatch(/DO df-mp2[^]*take b/);
    expect(run.facts.rulings!.find(({ kind }) => kind === "question")).toMatchObject({ slug: "df-mp2", decision: "go_on", text: "take b", asked: "two formats fit" });
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("is put three times at most in one step", async () => {
    const run = await runSpur({ ...ONE, max_item_attempts: 1 }, team(undefined, { impl: () => asks }));
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-df-mp2", "impl-df-mp2-a1", "impl-df-mp2-a2", "impl-df-mp2-a3"]);
    expect(run.value.landed).toEqual([]);
  });

  it("is not asked again when the run is carried on: the answer is in the journal", async () => {
    const journal = Journal.open("kept");
    const stop = new AbortController();
    const base = team(({ kind }) => (kind === "question" ? { text: "take b" } : undefined), { impl: () => asks });
    await runSpur(ONE, (prompt, label) => {
      if (label !== "impl-df-mp2-a1") return base(prompt, label);
      stop.abort(new Error("cut off"));
      throw new Error("cut off");
    }, { journal, signal: stop.signal }).catch(() => undefined);
    const run = await runSpur(ONE, team(), { journal });
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-df-mp2-a1"]);
    expect(at(run, "impl-df-mp2-a1").prompt).toContain("take b");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });
});

describe("a merge", () => {
  it("is held until the lead accepts it: sent back, the item goes on with its words", async () => {
    let seen = 0;
    const run = await runSpur(ONE, team(({ kind }) => (kind === "merge" && seen++ === 0 ? { decision: "go_on", text: "the list leaves it out" } : undefined)), { conversations: true });
    expect(of(run)).toEqual(["impl-df-mp2", "review-df-mp2", "impl-df-mp2", "review-df-mp2"]);
    expect(run.calls.findLast(({ label }) => label === "impl-df-mp2")!.opts.resume?.say).toContain("the list leaves it out");
    expect(run.value.landed).toEqual(["df-mp2"]);
  });

  it("does not happen where no lead answers", async () => {
    const base = team();
    const run = await runSpur(ONE, (prompt, label) => (label.startsWith("lead-") && prompt.includes("(merge)") ? { rulings: [] } : base(prompt, label)));
    expect(run.labels).not.toContain("deliver-w1");
    expect(run.value).toMatchObject({ landed: [], handed_over: [{ slug: "df-mp2", why: "it passed, and its lead gave no answer" }] });
  });

  it("tells the lead what no revert would undo, and records why it was taken all the same", async () => {
    const run = await runSpur(ONE, team(({ kind }) => (kind === "merge" ? { decision: "accept", text: "the item asks for the new format" } : undefined), { review: () => ({ ...REVIEWED, irreversible: "rewrites the files of old projects" }) }));
    expect(matters(run, "merge")[0]!.text).toMatch(/HELD AGAINST IT: .*rewrites the files of old projects/);
    expect(run.value).toMatchObject({ landed: ["df-mp2"], audit: [{ slug: "df-mp2", decision: "the item asks for the new format" }] });
  });
});

describe("items that build on each other", () => {
  const chain = (say: Say, first: object = { status: "red", summary: "cannot build" }) => team(say, { "impl-base": () => ({ ...first, ...tree("base") }), "impl-next": () => ({ status: "green", summary: "", ...tree("next") }), "impl-last": () => ({ status: "green", summary: "", ...tree("last") }) }, [{ ...PLAIN, slug: "base" }, { ...PLAIN, slug: "next", after: ["base"] }, { ...PLAIN, slug: "last", after: ["next"] }]);

  it("are done one after the other", async () => {
    const run = await runSpur(ONE, chain(() => undefined, { status: "green", summary: "" }));
    expect(run.value.landed).toEqual(["base", "next", "last"]);
    expect(run.labels.indexOf("impl-next")).toBeGreaterThan(run.labels.indexOf("deliver-w1"));
  });

  it("go on without one that was given up where their lead finds a way, and are given up where not", async () => {
    const rule = (decision: string): Say => ({ kind, id }) => (kind === "stuck" && !id.startsWith("base") ? { decision, text: "use the slow integrals" } : undefined);
    const without = await runSpur({ ...ONE, max_item_attempts: 1 }, chain(rule("go_on")));
    expect(matters(without, "stuck").find(({ id }) => id.startsWith("next"))!.text).toContain("prerequisite base ended as blocked");
    expect(at(without, "impl-next").prompt).toContain("use the slow integrals");
    expect(without.value).toMatchObject({ landed: ["next", "last"], blocked: [{ slug: "base" }], unfinished: [] });
    const none = await runSpur({ ...ONE, max_item_attempts: 1 }, chain(rule("give_up")));
    expect(none.value.blocked.map(({ slug }) => slug)).toEqual(["base", "next", "last"]);
  });

  it("are put in order by their lead where they wait for each other", async () => {
    const run = await runSpur(ONE, team(({ kind }) => (kind === "stuck" ? { decision: "go_on", text: "a first" } : undefined), {}, [{ ...PLAIN, slug: "a", after: ["b"] }, { ...PLAIN, slug: "b", after: ["a"] }]));
    expect(matters(run, "stuck")).toHaveLength(1);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
  });

  it("wait for what nobody brings yet: the next census brings that in before all else", async () => {
    let census = 0;
    const its = (...all: object[]) => all.map((one) => ({ ...PLAIN, ...one }));
    const run = await runSpur({ ...ONE, agents: 1, research_ahead: 1, max_waves: 2 }, team(undefined, {
      census: () => ({ gaps_remaining: 5, summary: "", items: (census += 1) === 1 ? its({ slug: "q", after: ["t"] }, { slug: "s", after: ["u"] }, { slug: "x" }) : its({ slug: "v", closes: ["u"] }, { slug: "t" }) }),
    }));
    expect(run.calls.find(({ label }) => label === "census-w2")!.prompt).toContain("MISSING PREREQUISITES, the one that holds up the most first: t (q waits for it); u (s waits for it).");
    expect([...run.value.landed].sort()).toEqual(["q", "s", "t", "v", "x"]);
  });

  it("stop a worker before it writes when one is missing, at the cost of no attempt", async () => {
    let census = 0;
    let asked = 0;
    const run = await runSpur({ ...ONE, max_waves: 2, max_item_attempts: 1 }, team(undefined, {
      census: () => ({ gaps_remaining: 5, summary: "", items: [{ ...PLAIN, slug: (census += 1) === 1 ? "q" : "t" }] }),
      "impl-q": () => ((asked += 1) === 1 ? { status: "blocked", summary: "there is no t", waits_for: ["t"], worktree_path: undefined, branch: undefined } : { status: "green", summary: "", ...tree("q") }),
    }));
    expect(run.value.landed).toEqual(["t", "q"]);
  });
});

describe("a prompt", () => {
  it("stays short: with the form of the answer, and without what the project and the item say themselves", async () => {
    const run = await runSpur({ ...ONE, compute: { enabled: false } }, team());
    const size = (label: string) => {
      const { prompt, opts } = at(run, label);
      // Where Tack is checked out is in it, and says nothing about its length.
      return workerPrompt({ ...opts, prompt }).replaceAll(process.cwd(), "/tack").length + JSON.stringify(opts.schema).length;
    };
    const sizes = Object.fromEntries(["census-w1", "lead-app-1", "impl-df-mp2", "review-df-mp2"].map((label) => [label, size(label)]));
    for (const [label, most] of Object.entries({ "census-w1": 5_500, "lead-app-1": 3_700, "impl-df-mp2": 4_800, "review-df-mp2": 4_600 })) expect([label, sizes[label], sizes[label]! <= most]).toEqual([label, sizes[label], true]);
  });
});

describe("what was found out", () => {
  const HANDOVER = "routes in api.py:40, add beside list_runs; pytest -k routes";
  const wrote = (slug: string, handover: string) => () => ({ status: "green", summary: `added ${slug}`, ...tree(slug), handover });

  it("goes with the work: census to worker, worker to reviewer, lead and whoever builds on it", async () => {
    const items = [{ ...PLAIN, slug: "base", files: "api.py: list_runs, a route like it" }, { ...PLAIN, slug: "next", after: ["base"] }];
    const census = () => ({ gaps_remaining: 1, summary: "", items, briefs: [{ area: "app", commands: "pytest -q", code: "api.py holds the routes" }] });
    const run = await runSpur(ONE, team(({ kind, id }) => (kind === "claim" && id.startsWith("base") ? { text: "follow list_runs" } : undefined), { census, "impl-base": wrote("base", HANDOVER) }, items));
    const worker = at(run, "impl-base").prompt;
    for (const known of ["a route like it", "follow list_runs", "api.py holds the routes", "pytest -q"]) expect(worker).toContain(known);
    expect(at(run, "review-base").prompt).toContain(HANDOVER);
    expect(at(run, "review-base").prompt).toContain("added base");
    expect(matters(run, "merge")[0]!.text).toContain(HANDOVER);
    expect(at(run, "impl-next").prompt).toContain(`WHAT IT BUILDS ON, from those who made it: [base] ${HANDOVER}`);
    expect(matters(run, "claim").find(({ id }) => id.startsWith("next"))!.text).toContain(HANDOVER);
  });

  it("is there for a new worker, too, where the conversation cannot be gone on with, and after a restart", async () => {
    const journal = Journal.open("handover");
    const stop = new AbortController();
    const base = team(({ kind }) => (kind === "merge" ? { decision: "go_on", text: "list it as well" } : undefined), { impl: wrote("df-mp2", HANDOVER) });
    let written = 0;
    const cut: Reply = (prompt, label) => {
      if (label !== "impl-df-mp2" || (written += 1) === 1) return base(prompt, label);
      stop.abort(new Error("cut off"));
      throw new Error("cut off");
    };
    await runSpur(ONE, cut, { journal, signal: stop.signal }).catch(() => undefined);
    const run = await runSpur(ONE, team(), { journal });
    expect(at(run, "impl-df-mp2").prompt).toContain(HANDOVER);
    expect(at(run, "impl-df-mp2").prompt).toContain("list it as well");
  });
});

describe("the chief of staff", () => {
  it("is there only where a run has several areas", async () => {
    const chiefs = (run: Run) => run.labels.filter((label) => label.startsWith("chief-"));
    expect(chiefs(await runSpur({ ...ONE, effort: undefined }, team()))).toEqual([]);
    const areas = [{ id: "a", name: "A" }, { id: "b", name: "B" }];
    expect(chiefs(await runSpur({ ...ONE, areas }, team(undefined, {}, [{ ...PLAIN, area: "a" }, { ...PLAIN, slug: "other", area: "b" }]))).length).toBeGreaterThan(0);
  });
});
