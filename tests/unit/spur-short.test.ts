/** Items nobody holds to a speed: read and run by one agent that did not write them, repaired by their author, looked at again by whoever found it. */
import { afterEach, describe, expect, it } from "@rstest/core";
import { readSettings } from "../../packages/spur/src/loop/settings.ts";
import { drive, happy, ITEM, type Reply, runSpur as runLoop } from "../spur-loop.ts";
import { clearWorlds, world } from "../spur-world.ts";

afterEach(clearWorlds);

const runSpur = (args: Parameters<typeof runLoop>[0], reply: Reply) => runLoop(args, reply, { conversations: true });
const PLAIN = { max_waves: 1, require_perf: false, backends: ["cpu"] };
/** More than one verifier: then the branch has a reader of its own beside them. */
const TWO = { ...PLAIN, verifiers: 2 };
/** As a census of today describes it: whoever writes begins at once. */
const CLEAR = { ...ITEM, theory: false } as typeof ITEM;
const problem = (title: string, more: object = {}) => ({ title, kind: "bug", where: "src/a.py:10", evidence: "$ a\nnan", expected: "E", pre_existing: false, ...more });
const good = (more: object = {}) => ({ status: "green", summary: "", problems: [], full_check: false, ...more });
const verdict = (more: object = {}) => ({ status: "green", summary: "", test_commands: "pytest", backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true }], evidence: [drive("cpu")], negative_control: { command: "c", broke: "b", failed: true }, ...more });
const steps = (labels: string[]) => labels.filter((label) => /^(impl|review|simplify|optimize|verify|repair|recheck)-/.test(label));
/** Answers in turn; the last one stays. */
const inTurn = (...answers: unknown[]) => () => (answers.length > 1 ? answers.shift() : answers[0]);

describe("an item nobody holds to a speed", () => {
  it("takes three agents when nothing is found: who writes it, who reads and runs it, and the lead for its merge", async () => {
    const run = await runSpur(PLAIN, happy({}, [CLEAR]));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.labels.filter((label) => /df-mp2|^lead-/.test(label))).toEqual(["impl-df-mp2", "verify-df-mp2", "lead-this-repository-1"]);
    // Nothing a reviewer or a verifier is told is lost on the one who is both.
    const alone = run.calls.find((call) => call.label === "verify-df-mp2")!;
    expect(alone.opts.by).toBeUndefined();
    const both = await runSpur({ ...PLAIN, verifiers: 2 }, happy());
    const told = (label: string) => both.calls.find((call) => call.label === label)!.prompt;
    const [from, to] = ["THIS IS THE ONE FULL READING", "Edit nothing in the repository."].map((mark) => told("review-df-mp2").indexOf(mark));
    expect(alone.prompt).toContain(told("review-df-mp2").slice(from, to));
    for (const rule of ["PROBLEMS are what must be fixed", "WHAT ELSE IT TOUCHES", "THE SAME MISTAKE AGAIN", "Never suggest a wider tolerance", "Negative control", "Drive it as a user would", "gates_weakened", "You did not write this code", "goes in problems, where it holds the merge up as well"]) expect(alone.prompt).toContain(rule);
  });

  it("is read and verified at the same moment where the run asks for more than one verifier", async () => {
    let working = 0;
    let most = 0;
    const base = happy();
    const reply: Reply = async (prompt, label) => {
      if (!/^(review|verify)-/.test(label)) return base(prompt, label);
      most = Math.max(most, (working += 1));
      await new Promise((next) => setTimeout(next, 20));
      working -= 1;
      return base(prompt, label);
    };
    const run = await runSpur(TWO, reply);
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2", "verify-df-mp2-v2"]);
    expect(most).toBe(2);
    const prompt = (label: string) => run.calls.find((call) => call.label === label)!.prompt;
    expect(prompt("verify-df-mp2")).toContain("do not time it");
    // What nobody ever computes holds no branch up.
    for (const label of ["review-df-mp2", "verify-df-mp2"]) expect(prompt(label)).toContain("The input has to be one that occurs in the work this software is for");
    expect(prompt("verify-df-mp2")).not.toContain("decide the speed gate");
    expect(prompt("impl-df-mp2")).not.toContain("TIME IT EARLY");
  });

  it("keeps the steps for speed where the run or the item asks for speed", async () => {
    const asked = await runSpur({ ...PLAIN, require_perf: true }, happy());
    expect(asked.labels).toContain("simplify-df-mp2");
    const rounds = await runSpur({ ...PLAIN, optimize_rounds: 1 }, happy());
    expect(rounds.labels).toContain("optimize-df-mp2-1");
    const perf = await runSpur(PLAIN, happy({}, [{ ...ITEM, kind: "perf" }]));
    expect(perf.labels).toContain("simplify-df-mp2");
  });

  it("lets its lead have a fault repaired that the target branch has too", async () => {
    const old = problem("null entries", { pre_existing: true });
    const fresh = () => happy({ verify: () => verdict({ problems: [old] }), recheck: () => good() });
    const base = fresh();
    const taking: Reply = (prompt, label) => {
      const answer = base(prompt, label) as { rulings?: { kind?: string }[] };
      return label.startsWith("lead-") && prompt.includes("HAS THESE TOO") ? { ...answer, rulings: answer.rulings!.map((one) => ({ ...one, take: ["null entries"] })) } : answer;
    };
    const taken = await runSpur(PLAIN, taking);
    expect(taken.value.landed).toEqual(["df-mp2"]);
    expect(steps(taken.labels)).toEqual(["impl-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "recheck-df-mp2-verify-r1"]);
    // Left where it is, it goes to the ledger and costs this item nothing.
    const left = await runSpur(PLAIN, fresh());
    expect(steps(left.labels)).toHaveLength(2);
    expect(left.calls.find((call) => call.label.startsWith("ledger-"))!.prompt).toContain("null entries");
  });

  it("tells every agent, its lead too, that publishing holds nothing up", async () => {
    const run = await runSpur(TWO, happy());
    for (const start of ["impl-", "review-", "verify-", "lead-"]) expect(run.calls.find((call) => call.label.startsWith(start))!.prompt).toContain("PUBLISHING IS NOT PART OF AN ITEM");
  });

  it("is repaired by its author, and only who found the problem looks again, each in the conversation it was in", async () => {
    const idea = { title: "one table", area: "architecture", when: "now", where: "a", problem: "p", change: "c", benefit: "b" };
    const run = await runSpur(PLAIN, happy({ verify: () => verdict({ problems: [problem("null entries")], suggestions: [idea] }), recheck: () => good() }, [CLEAR]));
    expect(run.value).toMatchObject({ landed: ["df-mp2"], audit: [{ repairs: 1 }] });
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "recheck-df-mp2-verify-r1"]);
    // The lead rules on the report, and then on the merge.
    expect(run.labels.filter((label) => label.startsWith("lead-"))).toHaveLength(2);
    const [repair, recheck] = ["repair-", "recheck-"].map((start) => run.calls.find((call) => call.label.startsWith(start))!.opts);
    expect(repair!.resume).toMatchObject({ child: "impl-df-mp2" });
    expect(repair!.resume!.say).toContain("null entries");
    expect(repair!.resume!.say).toContain("one table");
    expect(recheck).toMatchObject({ resume: { child: "verify-df-mp2" } });
    // Where the conversation does not open, a new agent has all it needs.
    expect(repair!.prompt).toContain("THE ITEM");
    expect(repair!.prompt).toContain("null entries");
  });

  it("brings what both found to its lead at once, and each looks again at its own", async () => {
    const run = await runSpur(TWO, happy({ review: () => ({ summary: "", problems: [problem("read")], suggestions: [] }), verify: () => verdict({ problems: [problem("seen")] }), recheck: () => good() }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.labels.filter((label) => label.startsWith("repair"))).toHaveLength(1);
    const of = (mark: string) => run.calls.find((call) => call.label.startsWith(`recheck-df-mp2-${mark}`))!.opts.resume!;
    expect(of("review").say).toContain('"read"');
    expect(of("review").say).not.toContain('"seen"');
    expect(of("verify")).toMatchObject({ child: "verify-df-mp2-v2" });
    expect(run.calls.filter((call) => call.label.startsWith("lead-") && call.prompt.includes('"seen"') && call.prompt.includes('"read"')).length).toBeGreaterThan(0);
  });

  it("is verified anew, by the same agent, when the verification was red", async () => {
    const run = await runSpur(PLAIN, happy({ verify: inTurn(verdict({ status: "red", summary: "1 failed" }), verdict()) }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "verify-df-mp2-r1"]);
    expect(run.calls.find((call) => call.label === "verify-df-mp2-r1")!.opts.resume).toMatchObject({ child: "verify-df-mp2" });
  });

  it("is not merged while a problem is still there, and somebody else repairs what its author could not", async () => {
    const still = () => good({ problems: [problem("stays")] });
    const run = await runSpur({ ...PLAIN, max_repair_rounds: 3, max_item_attempts: 1 }, happy({ verify: () => verdict({ problems: [problem("stays")] }), recheck: still }, [{ ...ITEM, rounds: 3 } as typeof ITEM]));
    expect(run.value.landed).toEqual([]);
    const repairs = run.calls.filter((call) => call.label.startsWith("repair-"));
    expect(repairs.map((call) => call.opts.resume?.child)).toEqual(["impl-df-mp2", "impl-df-mp2", undefined]);
    expect(repairs[2]!.prompt).toContain("ATTACK THE PREMISE");
    // Its tests pass: with its rounds used up, whether it is merged is decided, and "no" leaves it out.
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual(["decide-df-mp2"]);
    // A test that fails is no matter of opinion: nobody is asked.
    const failing = await runSpur({ ...PLAIN, max_item_attempts: 1 }, happy({ verify: () => verdict({ status: "red", summary: "1 failed" }) }, [CLEAR]));
    expect(failing.value.landed).toEqual([]);
    expect(failing.labels.filter((label) => label.startsWith("decide-"))).toEqual([]);
  });

  it("does not merge what one of the two did not answer", async () => {
    for (const dead of ["review", "verify"]) expect((await runSpur(TWO, happy({ [dead]: () => null }))).value.landed).toEqual([]);
    expect((await runSpur(PLAIN, happy({ verify: () => null }))).value.landed).toEqual([]);
  });

  it("asks a new agent when the conversation gives no answer", async () => {
    const run = await runSpur(PLAIN, happy({ verify: () => verdict({ problems: [problem("x")] }), repair: inTurn(null, { status: "green", summary: "" }), recheck: () => good() }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.calls.filter((call) => call.label.startsWith("repair-")).map((call) => call.opts.resume?.child)).toEqual(["impl-df-mp2", undefined]);
  });

  it("is planned anew, by the same agent, once what its research waited for is merged", async () => {
    const w = world({ a: { a: "1" }, b: { b: "1" } }, {
      "research-b": inTurn({ status: "blocked", algorithm: "", oracle_files: "", plan: "after a", waits_for: ["a"] }, { status: "ok", algorithm: "x", oracle_files: "f", plan: "p", touches: ["b"] }),
    });
    const run = await w.run(PLAIN, { conversations: true });
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
    const asked = run.calls.filter((call) => call.label === "research-b");
    expect(asked).toHaveLength(2);
    expect(asked[1]!.opts.resume).toMatchObject({ child: "research-b" });
    expect(run.labels.indexOf("impl-b")).toBeGreaterThan(run.labels.indexOf("verify-a"));
  });

  it("has every test run again where the first verification was red", async () => {
    const w = world({ a: { a: "1" } }, { "verify-": inTurn(verdict({ status: "red", summary: "1 failed" }), verdict()) });
    const run = await w.run(PLAIN);
    expect(run.value.landed).toEqual(["a"]);
    expect(run.calls.find((call) => call.label === "verify-a-r1")!.prompt).toContain("1) Run the unit tests the change can reach");
  });

  it("runs no test twice that its author and the quick check ran, and is checked by program again after a repair", async () => {
    const w = world({ a: { a: "1" } }, {
      "impl-": (tree) => {
        w.git("worktree", "add", "-q", "-b", "spur/a", tree, "dev");
        w.commit("a", { a: "1" });
        return { status: "green", summary: "", worktree_path: tree, branch: "spur/a", test_commands: "pytest tests/test_a.py" };
      },
      "verify-": () => verdict({ problems: [problem("x")] }),
      // The first repair breaks what the quick check looks at.
      "repair-": (tree) => {
        w.commit("a", w.at(tree, "ls-files").includes("left") ? { right: "", left: "2" } : { left: "", right: "" });
        if (w.at(tree, "log", "--format=%s").split("\n").length > 3) {
          w.at(tree, "rm", "-q", "right");
          w.at(tree, "commit", "-qm", "mended");
        }
        return { status: "green", summary: "" };
      },
      "recheck-": (tree) => good({ head_sha: w.at(tree, "rev-parse", "HEAD") }),
    });
    const run = await w.run(PLAIN);
    expect(run.value.landed).toEqual(["a"]);
    const verify = run.calls.find((call) => call.label === "verify-a")!.prompt;
    expect(verify).toContain('its author ran "pytest tests/test_a.py"');
    expect(verify).not.toContain("TESTS OF A STEP), and the one regression case");
    expect(steps(run.labels)).toEqual(["impl-a", "verify-a", "repair-a-1", "repair-a-review-1-r1", "recheck-a-verify-r1"]);
    // Its lead hears that what came after the verification was checked, so that nobody sends the branch back for a second run of the tests.
    const merge = run.calls.find((call) => call.label.startsWith("lead-") && call.prompt.includes("HELD AGAINST IT"))!.prompt;
    expect(merge).toContain("what was repaired after it was looked at by whoever had found it");
    expect(merge).toContain("The project's quick check passed on that commit");
  });
});

describe("an item held to a speed", () => {
  it("takes the short way unless the run says otherwise", () => {
    expect([readSettings().speedBeside, readSettings({ speed_beside: false }).speedBeside]).toEqual([true, false]);
  });

  const FAST = { ...PLAIN, require_perf: true, speed_beside: true, max_optimize_rounds: 3, max_item_attempts: 1 };
  const timed = (t_s: number, more: object = {}) => ({ ...verdict(more), backends: [{ backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s, threads: 8 }], t_oracle_s: 1, oracle_threads: 8 });
  const times = (t_s: number, more: object = {}) => ({ ...good(more), backends: [{ backend: "cpu", ran: true, t_s, threads: 8 }], t_oracle_s: 1, oracle_threads: 8, evidence: [drive("cpu")] });

  it("is read, then verified and timed, and that is all when it is fast enough", async () => {
    const run = await runSpur(FAST, happy({ verify: () => timed(0.5) }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2"]);
    const prompt = (label: string) => run.calls.find((call) => call.label === label)!.prompt;
    expect(prompt("impl-df-mp2")).toContain("no later step works on the speed");
    expect(prompt("verify-df-mp2")).toContain("decide the speed gate");
    // How often is decided by what the pairs say: no step asks for a number of runs.
    expect(prompt("impl-df-mp2")).toContain("The whole benchmark is timed by Verify, not here");
    // The one who writes the benchmark finds its size; nobody looks for another.
    expect(prompt("impl-df-mp2")).toContain("now is when its size is found (SIZE in BENCHMARK)");
    expect(prompt("verify-df-mp2")).toContain("at the size its entry names and no other");
    for (const label of ["impl-df-mp2", "verify-df-mp2"]) {
      expect(prompt(label)).toContain("Stop as soon as every pair lies on the same side of the speed that is asked for");
      expect(prompt(label)).not.toMatch(/best of \d/);
      // A slow part does not hide behind the rest of the run.
      expect(prompt(label)).toContain("WHAT IS TIMED is what the item adds");
      expect(prompt(label)).toContain("The benchmark itself compares what it computed");
    }
  });

  it("tells who writes next what the reviews of other branches found, and never of its own", async () => {
    const second = { ...ITEM, slug: "df-mp3", title: "DF-MP3", after: ["df-mp2"] };
    const said = () => ({ summary: "", problems: [problem("a new test runs a whole SCF")], suggestions: [] });
    const deliver = (prompt: string) => ({ status: "ok", summary: "", merged: ["df-mp2", "df-mp3"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] });
    const base = happy({ deliver, verify: () => timed(0.5), recheck: () => times(0.5) }, [ITEM, second]);
    const run = await runSpur({ ...FAST, max_waves: 2 }, (prompt, label) => (label === "review-df-mp2" ? said() : base(prompt, label)));
    const wrote = (slug: string) => run.calls.find((call) => call.label === `impl-${slug}`)!.prompt;
    expect(run.value.landed).toEqual(["df-mp2", "df-mp3"]);
    expect(wrote("df-mp2")).toContain("BEFORE YOU RETURN read your whole diff once");
    expect(wrote("df-mp2")).not.toContain("REVIEWS OF OTHER BRANCHES");
    expect(wrote("df-mp3")).toContain("REVIEWS OF OTHER BRANCHES IN THIS RUN FOUND: a new test runs a whole SCF.");
  });

  it("is sent back by its lead at the merge: its author does that, its times are taken again, and nothing else is repeated", async () => {
    let asked = 0;
    const base = happy({ verify: () => timed(0.5), recheck: () => times(0.4) });
    const run = await runSpur({ ...FAST, max_item_attempts: 2 }, (prompt, label) => {
      const answer = base(prompt, label) as { rulings?: object[] };
      return label.startsWith("lead-") && prompt.includes("(merge)") && (asked += 1) === 1 ? { ...answer, rulings: answer.rulings!.map((one) => ({ ...one, decision: "go_on", text: "compare the benchmark with the oracle's numbers" })) } : answer;
    });
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2", "repair-df-mp2-1-lead", "recheck-df-mp2"]);
    expect(run.calls.find((call) => call.label === "repair-df-mp2-1-lead")!.opts.resume?.child).toBe("impl-df-mp2");
    expect(run.calls.find((call) => call.label === "recheck-df-mp2")!.prompt).toContain("compare the benchmark with the oracle's numbers");
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(run.facts.items["df-mp2"]!.note).toContain("2.50x faster");
  });

  it("is made faster by its author, and timed again by the verifier, until it is fast enough", async () => {
    const run = await runSpur(FAST, happy({ verify: () => timed(4), recheck: inTurn(times(2), times(0.8)) }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "recheck-df-mp2-verify-r1", "repair-df-mp2-2", "recheck-df-mp2-verify-r2"]);
    const repairs = run.calls.filter((call) => call.label.startsWith("repair-"));
    expect(repairs.map((call) => call.opts.resume?.child)).toEqual(["impl-df-mp2", "impl-df-mp2"]);
    expect(repairs[1]!.prompt).toContain("2.00x slower");
    expect(run.calls.find((call) => call.label === "recheck-df-mp2-verify-r1")!.opts.resume).toMatchObject({ child: "verify-df-mp2" });
    // Its lead is not asked about a speed that was measured.
    expect(run.calls.filter((call) => call.label.startsWith("lead-") && call.prompt.includes("slower than it must be"))).toEqual([]);
  });

  it("is not merged when it stays too slow, after as many repairs as the run allows", async () => {
    const run = await runSpur({ ...FAST, max_optimize_rounds: undefined, max_item_attempts: 4 }, happy({ verify: () => timed(4), recheck: () => times(4) }));
    expect(run.value).toMatchObject({ landed: [], unfinished: [], blocked: [{ slug: "df-mp2", why: expect.stringContaining("after 3 rounds of work on its speed") }] });
    // No attempt begins anew behind that, and nobody is asked to accept the speed.
    expect(steps(run.labels).filter((label) => !label.startsWith("recheck-"))).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "repair-df-mp2-2", "repair-df-mp2-3"]);
    expect(run.labels.filter((label) => label.startsWith("decide-"))).toEqual([]);
    expect(run.calls.find((call) => call.label === "repair-df-mp2-2")!.prompt).toContain("This is round 2 of 3 for its speed");
  });

  it("is timed once, when its reader has nothing more against the code", async () => {
    const found = (...problems: object[]) => ({ summary: "", problems, suggestions: [] });
    const first = problem("allocates in the loop", { kind: "rule", where: "src/a.cpp:10" });
    const second = problem("null entries");
    const run = await runSpur(FAST, happy({ review: () => found(first), verify: () => timed(0.5), recheck: inTurn(good({ full_check: true, problems: [second] }), good()) }));
    expect(run.value.landed).toEqual(["df-mp2"]);
    expect(steps(run.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "repair-df-mp2-1", "recheck-df-mp2-review-r1", "repair-df-mp2-2", "recheck-df-mp2-review-r2", "verify-df-mp2-r2"]);
    expect(run.calls.find((call) => call.label === "review-df-mp2")!.prompt).toContain("Name every place at once");
    expect(run.value).toMatchObject({ audit: [{ speed: expect.stringContaining("2.00x") }] });
  });

  it("is timed again when code was repaired that the verifier had timed, and not for a text", async () => {
    const after = (kind: string, where: string) =>
      runSpur(FAST, happy({ verify: () => timed(0.5, { problems: [problem("P", { kind, where })] }), recheck: () => times(0.8) }));
    const code = await after("rule", "src/a.cpp:10");
    expect(code.value).toMatchObject({ landed: ["df-mp2"], audit: [{ speed: expect.stringContaining("1.25x") }] });
    const timing = (run: typeof code) => run.calls.find((call) => call.label === "recheck-df-mp2-verify-r1")!.prompt.includes("time the benchmark (");
    expect(timing(code)).toBe(true);
    expect(timing(await after("rule", "docs/a.md"))).toBe(false);
  });

  it("does not wait with the timing for a text that is wrong, nor for what its lead does not want changed", async () => {
    const words = await runSpur(FAST, happy({ review: () => ({ summary: "", problems: [problem("old page", { kind: "docs", where: "docs/a.md" })], suggestions: [] }), verify: () => timed(0.5), recheck: () => good() }));
    expect(steps(words.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2", "repair-df-mp2-1", "recheck-df-mp2-review-r1"]);
    const base = happy({ review: () => ({ summary: "", problems: [problem("null entries")], suggestions: [] }), verify: () => timed(0.5) });
    const refused = await runSpur(FAST, (prompt, label) => {
      const answer = base(prompt, label) as { rulings?: object[] };
      return label.startsWith("lead-") && prompt.includes("null entries") && answer.rulings ? { ...answer, rulings: answer.rulings.map((one) => ({ ...one, decision: prompt.includes("(merge)") ? "accept" : "go_on", refused: [{ title: "null entries", why: "never null" }] })) } : answer;
    });
    expect(steps(refused.labels)).toEqual(["impl-df-mp2", "review-df-mp2", "verify-df-mp2-r1"]);
    expect(refused.value.landed).toEqual(["df-mp2"]);
  });

  it("goes through Simplify and Optimize with speed_beside false", async () => {
    const run = await runSpur({ ...FAST, speed_beside: false }, happy({ verify: () => timed(0.5) }));
    expect(run.labels).toContain("simplify-df-mp2");
  });
});
