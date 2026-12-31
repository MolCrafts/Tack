/**
 * What may go wrong between a finished branch and the target branch: git does
 * not move the target, somebody else does, a branch is not what was verified,
 * and the run is cut off between a merge or a revert and its record. On a real
 * repository with stubbed agents (../spur-world.ts).
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { repository } from "../../packages/spur/src/loop/git.ts";
import { trunk, type Trunk } from "../../packages/spur/src/loop/trunk.ts";
import { EVIDENCE, happy, ITEM, REVIEWED, runSpur } from "../spur-loop.ts";
import { clearWorlds, MERGE, world, worlds } from "../spur-world.ts";

afterEach(clearWorlds);

interface Result {
  status: string;
  landed: string[];
  unfinished: { slug: string; branch: string | null; why: string }[];
  merge_refused?: string;
  suites: { last_green: string | null; target: string; unproven: string[] } | null;
}
const result = (run: { value: unknown }) => run.value as Result;
const item = (slug: string) => ({ ...ITEM, kind: "capability" as const, slug });
const NO_CENSUS = { census: () => ({ gaps_remaining: 0, items: [], summary: "" }) };

/** The trunk whose checkout is looked at: `then` runs at the n-th look after a refusal. */
const watched = (own: Trunk, n: number, then: () => void): Trunk => {
  let looks = 0;
  return { ...own, state: async () => ((looks += 1) === n && then(), own.state()) };
};

/** A branch of its own worktree with one commit, as an earlier part of the run left it. */
function branch(w: ReturnType<typeof world>, slug: string, files: Record<string, string>): string {
  w.git("worktree", "add", "-q", "-b", `spur/${slug}`, w.treeOf(slug), "dev");
  w.commit(slug, files);
  return w.git("rev-parse", `spur/${slug}`);
}

describe("moving the target branch", () => {
  it("tells apart that it moved from that git would not move it", async () => {
    const w = world({ a: {} });
    branch(w, "a", { a: "1" });
    await w.trunk.gather(["spur/a"]);
    w.git("commit", "-q", "--allow-empty", "-m", "somebody else");
    expect(await w.trunk.land()).toBe("moved");
    await w.trunk.gather(["spur/a"]);
    writeFileSync(join(w.dir, "a"), "not in git");
    const refused = await w.trunk.land();
    expect(refused).toMatchObject({ refused: expect.stringContaining("would be overwritten") });
    const before = await w.trunk.state();
    rmSync(join(w.dir, "a"));
    expect(await w.trunk.state()).not.toBe(before);
    expect(await w.trunk.land()).toBe("landed");
    expect(w.inDev()).toContain("a");
  });

  it("waits when git refuses, asks no agent, and merges as soon as the checkout changed", async () => {
    const w = world({ a: { a: "1" } });
    writeFileSync(join(w.dir, "a"), "somebody's own file");
    let checks = 0;
    const own = watched({ ...w.trunk, check: (tree) => ((checks += tree === undefined ? 1 : 0), w.trunk.check(tree)) }, 4, () => rmSync(join(w.dir, "a")));
    const run = await w.run({}, { trunk: own });
    expect(run.value.landed).toEqual(["a"]);
    expect(run.labels.filter((label) => /^(merge|mend|culprits)-/.test(label))).toEqual([]);
    expect(run.logs.filter((line) => line.startsWith("dev takes no merge: "))).toHaveLength(1);
    expect(run.logs.find((line) => line.startsWith("dev takes no merge: "))).toContain("would be overwritten");
    // Once before, and once after the checkout changed.
    expect(checks).toBe(2);
    expect(result(run).merge_refused).toBeUndefined();
  });

  it("ends with everything kept when git goes on refusing and nothing else is left, and lands it when carried on", async () => {
    const w = world({ a: { a: "1" } });
    writeFileSync(join(w.dir, "a"), "somebody's own file");
    const dir = mkdtempSync(join(tmpdir(), "spur-landing-"));
    worlds.push(dir);
    const first = Journal.open("one", { dir });
    const run = await w.run({}, { journal: first });
    first.close();
    expect(result(run)).toMatchObject({ status: "merge_refused", landed: [], merge_refused: expect.stringContaining("would be overwritten"), unfinished: [{ slug: "a", branch: "spur/a", why: expect.stringContaining("waits for its merge") }] });
    expect(run.facts.items.a).toMatchObject({ state: "green", note: expect.stringContaining("would be overwritten") });
    expect(run.pauses.reduce((sum, ms) => sum + ms, 0)).toBeGreaterThan(30 * 60_000);
    rmSync(join(w.dir, "a"));
    const second = Journal.open("two", { dir, from: "one" });
    const rest = await w.run({}, { journal: second });
    second.close();
    expect(rest.value.landed).toEqual(["a"]);
    expect(rest.labels.filter((label) => label.endsWith("-a"))).toEqual([]);
  });

  it("sends nobody to repair a merge that git would not let be taken out: it is taken out later", async () => {
    let free = () => undefined as void;
    const w: ReturnType<typeof world> = world({ b: { b: "1", bad: "1" } }, {
      "culprits-": () => {
        writeFileSync(join(w.dir, "bad"), "edited by somebody");
        free = () => w.git("checkout", "-q", "--", "bad") as unknown as void;
        return { cause: "branches", summary: "b", culprits: [{ slug: "b", why: "bad" }] };
      },
      "mend-": () => {
        throw new Error("nobody may be asked");
      },
    });
    const run = await w.run({}, { trunk: watched(w.trunk, 3, () => free()) });
    expect(run.labels.filter((label) => label.startsWith("mend-"))).toEqual([]);
    expect(run.logs.some((line) => line.startsWith("b: taken out of dev again"))).toBe(true);
    expect(w.inDev()).not.toContain("bad");
    expect(result(run)).toMatchObject({ landed: [], suites: { target: "green", last_green: w.git("rev-parse", "dev"), unproven: [] } });
  });

  it("does not merge for ever into a branch that moves during every check", async () => {
    const w = world({ a: { a: "1" } });
    let checks = 0;
    const own: Trunk = { ...w.trunk, check: async (tree) => {
      const ran = await w.trunk.check(tree);
      if (tree === undefined && (checks += 1) <= 4) w.git("commit", "-q", "--allow-empty", "-m", `busy ${checks}`);
      return ran;
    } };
    const run = await w.run({}, { trunk: own });
    expect(run.value.landed).toEqual(["a"]);
    expect(run.logs.some((line) => line.startsWith("dev takes no merge: it moved during each of the last 3 checks"))).toBe(true);
    expect(checks).toBe(5);
  });
});

describe("a branch an earlier run verified", () => {
  it("worker and reviewer speak in tests, and leave the project's check to Tack", async () => {
    const answers = [{ ...REVIEWED, status: "red", tests_ok: false, problems: [{ title: "odd electrons", kind: "acceptance", where: "a:1", evidence: "1 failed", expected: "E", test: "pytest -k odd_electrons" }] }, REVIEWED];
    const w = world({ a: { left: "1" } }, { "review-a": () => answers.shift(), "repair-a": () => ({ status: "green", summary: "guarded" }) });
    const run = await w.run({}, { conversations: true });
    const of = (label: string) => run.calls.find((call) => call.label === label)!;
    expect(of("review-a").prompt).toContain("A PROBLEM IS A TEST");
    const { say } = of("repair-a-r1").opts.resume!;
    expect(say).toContain("pytest -k odd_electrons");
    for (const text of [of("impl-a").prompt, say]) expect(text).toContain(`Tack runs \`${MERGE.check}\``);
    expect(run.value.landed).toEqual(["a"]);
  });

  it("is worked on again when its head is another commit, and merged when it is that one", async () => {
    for (const merge of [MERGE, undefined]) {
      const w = world({ kept: { kept: "1" }, moved: { moved: "1" } }, NO_CENSUS);
      const verified = [
        { slug: "kept", commit: branch(w, "kept", { kept: "1" }) },
        { slug: "moved", commit: branch(w, "moved", { moved: "1" }) },
      ];
      w.commit("moved", { moved: "2" }, "after the verification");
      const base = happy({
        ...NO_CENSUS,
        deliver: (prompt) => {
          const merged = ["kept", "moved"].filter((slug) => prompt.includes(`"slug":"${slug}"`));
          for (const slug of merged) w.git("merge", "-q", "--no-ff", "--no-edit", `spur/${slug}`);
          return { status: "ok", summary: "", merged, failed: [] };
        },
        impl: (prompt) => ({ status: "green", summary: "", branch: "spur/moved", worktree_path: w.treeOf("moved"), prompt }),
      });
      const run = merge ? await w.run({ verified, max_waves: 2 }) : await runSpur({ max_waves: 2, agents: 4, backends: ["cpu"], target_branch: "dev", verified }, base, { repository: repository(w.dir) });
      expect(run.labels.filter((label) => label.startsWith("impl-"))).toEqual(["impl-moved"]);
      expect(run.calls.find((call) => call.label === "impl-moved")!.prompt).toContain("not at the verified commit");
      expect([...run.value.landed].sort()).toEqual(["kept", "moved"]);
    }
  });
});

describe("carried on around a merge", () => {
  const journalled = () => {
    const dir = mkdtempSync(join(tmpdir(), "spur-landing-"));
    worlds.push(dir);
    return dir;
  };

  it("records that a merge of an earlier part of the run was taken out again, before the item goes on", async () => {
    const w: ReturnType<typeof world> = world({ b: {} }, {
      ...NO_CENSUS,
      "culprits-": () => ({ cause: "branches", summary: "b", culprits: [{ slug: "b", why: "remove bad" }] }),
      "impl-b": () => (stop.abort("restart"), Promise.reject(new Error("cut off"))),
    });
    const stop = new AbortController();
    const merged = (journal: Journal) => {
      journal.write({ e: "queued", item: item("b"), round: 1 });
      journal.write({ e: "settled", settled: { slug: "b", outcome: "merged", wave: 1, worktree: w.treeOf("b"), note: { slug: "b", kind: "capability", branch: "spur/b", merge: w.git("rev-parse", "dev"), closes: [] } } });
    };
    branch(w, "b", { b: "1", bad: "1" });
    await w.trunk.test(w.git("rev-parse", "dev"));
    w.git("merge", "-q", "--no-ff", "--no-edit", "spur/b");
    const journal = Journal.open("one", { dir: journalled() });
    merged(journal);
    await expect(w.run({}, { journal, signal: stop.signal })).rejects.toBe("restart");
    expect(w.inDev()).not.toContain("bad");
    expect(journal.past()).toMatchObject({ settled: [{ outcome: "merged" }, { slug: "b", outcome: "in_progress" }], open: [{ item: { slug: "b" }, retry: { branch: "spur/b", attempt: 1, reverted: true, why: expect.stringContaining("git revert") } }] });
    journal.close();
  });

  it("proves a merge whose record was lost, and has it taken out when it is wrong", async () => {
    const asked: string[] = [];
    const w: ReturnType<typeof world> = world({ b: {} }, {
      ...NO_CENSUS,
      "culprits-": (_dir, prompt) => (asked.push(prompt), { cause: "branches", summary: "b", culprits: [{ slug: "b", why: "remove bad" }] }),
    });
    const journal = Journal.open("lost");
    const agents = await happy();
    branch(w, "b", { b: "1", bad: "1" });
    await w.trunk.test(w.git("rev-parse", "dev"));
    // Every step has its answer, the merge is in the target branch, and nothing says so.
    journal.write({ e: "queued", item: item("b"), round: 1 });
    journal.write({ e: "answer", key: "b/0/claim", value: { id: "b/0/claim", decision: "go_on", text: "" } });
    for (const label of ["impl", "review"]) {
      const answer = agents("", `${label}-b`) as object;
      journal.write({ e: "answer", key: `b/0/${label}-b`, value: label === "impl" ? { ...EVIDENCE, ...answer, branch: "spur/b", worktree_path: w.treeOf("b") } : answer });
    }
    w.git("merge", "-q", "--no-ff", "--no-edit", "spur/b");
    const merge = w.git("rev-parse", "dev");
    const run = await w.run({ max_item_attempts: 1 }, { journal });
    expect(run.logs.some((line) => line.startsWith("merged b "))).toBe(true);
    // The first suite may be over before the item is back at its merge; then it runs once more.
    expect(asked.at(-1)!.includes(`"merge":"${merge}"`)).toBe(true);
    expect(w.inDev()).not.toContain("bad");
    expect(run.value.landed).toEqual([]);
  });

  it("does not count as merged what was reverted just before the run was cut off", async () => {
    const w = world({ b: {} }, NO_CENSUS);
    branch(w, "b", { b: "1" });
    w.git("merge", "-q", "--no-ff", "--no-edit", "spur/b");
    const merge = w.git("rev-parse", "dev");
    w.git("revert", "--no-edit", "-m", "1", merge);
    const reverted = w.git("rev-parse", "dev");
    const journal = Journal.open("half");
    journal.write({ e: "queued", item: item("b"), round: 1 });
    journal.write({ e: "settled", settled: { slug: "b", outcome: "merged", wave: 1, worktree: w.treeOf("b"), note: { slug: "b", kind: "capability", branch: "spur/b", merge, closes: [] } } });
    const run = await w.run({ max_item_attempts: 2 }, { journal });
    expect(run.calls.find(({ label }) => label === "impl-b")!.prompt).toContain(`git revert ${reverted.slice(0, 12)} there`);
    expect(journal.past().settled[1]).toMatchObject({ slug: "b", outcome: "in_progress" });
    // Its author changed nothing after that.
    expect(run.value.landed).toEqual([]);
  });

  it("says which merges no suite has proven, and what is red", async () => {
    const w = world({ a: { a: "1", bad: "1" } }, { "culprits-": () => ({ cause: "machine", summary: "", culprits: [] }) });
    const green = w.git("rev-parse", "dev");
    await w.trunk.test(green);
    expect(result(await w.run()).suites).toEqual({ last_green: green, target: "red", unproven: ["a"] });
    expect((await runSpur({ max_waves: 1 }, happy())).value).toMatchObject({ suites: null });
  });

  it("goes on removing what an earlier part of the run could not remove", async () => {
    const dir = journalled();
    const asked: string[][] = [];
    const finisher = (stuck: boolean) => ({
      finish: async ({ items }: { items: readonly { slug: string }[] }) => (asked.push(items.map(({ slug }) => slug)), { done: [], left: stuck ? items.filter(({ slug }) => slug === "df-mp2").map(({ slug }) => ({ slug, why: "locked" })) : [] }),
      untracked: async () => new Set<string>(),
      sweep: async () => ({ removed: [], left: [] }),
      kept: async () => [],
    });
    const args = { max_waves: 1 };
    const first = Journal.open("one", { dir });
    await runSpur(args, happy(), { journal: first, finisher: finisher(true) });
    first.close();
    asked.length = 0;
    const second = Journal.open("two", { dir, from: "one" });
    await runSpur(args, happy(NO_CENSUS), { journal: second, finisher: finisher(false) });
    second.close();
    expect(asked.flat()).toContain("df-mp2");
  });
});

describe("the project's commands", () => {
  it("run with their output in a log file, and not at all once the run is over", async () => {
    const w = world({}, {}, { check: "echo base $TACK_BASE; echo oops >&2; echo 'failing: t1'; exit 3", suites: ["touch ran", "true"] });
    const head = w.git("rev-parse", "dev");
    const ran = await w.trunk.check(w.dir);
    expect(ran).toMatchObject({ ok: false, failing: ["t1"] });
    const log = /all of it: (\S+)\)/.exec(ran.output)![1]!;
    expect(readFileSync(log, "utf8")).toContain(`base ${head}`);
    expect(readFileSync(log, "utf8")).toContain("oops");
    expect(ran.output).toContain("$ echo base");
    const over = AbortSignal.abort(new Error("the run ended"));
    const late = trunk(w.dir, MERGE, { target: "dev", prefix: "late/" }, over);
    await expect(late.check(w.dir)).rejects.toThrow("the run ended");
    await expect(late.test(head)).rejects.toThrow("the run ended");
    expect(existsSync(join(w.dir, ".tack", "tmp", "suite", "ran"))).toBe(false);
  });
});
