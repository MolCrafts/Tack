/** One real local ref transaction and its next process, with scripted agents. */
import { afterEach, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentCall } from "../../packages/spur/src/core/engine.ts";
import { chiefTarget, claim } from "../../packages/spur/src/loop/chief-git.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { readSettings } from "../../packages/spur/src/loop/settings.ts";
import { Tuning } from "../../packages/spur/src/loop/tuning.ts";
import { happy, ITEM, runSpur } from "../spur-loop.ts";

// Offline pin: the twenty answered repair spent records in event order.
// Columns are input, output and elapsed ms. Tuning counts both token columns.
const repairs = [
  [1547389, 8705, 217121], [2214917, 9710, 241806], [3821065, 11195, 318482], [5603506, 18027, 444186],
  [10465248, 25585, 681791], [6375667, 16587, 475458], [5993218, 12657, 359109], [1538849, 7832, 234747],
  [980266, 6069, 178008], [7209222, 27501, 903457], [2422650, 14354, 393144], [1086483, 4127, 149961],
  [594843, 3577, 119362], [1255942, 3788, 138064], [2927243, 9808, 315127], [1065457, 3213, 118487],
  [985613, 5260, 257188], [1731147, 5132, 202053], [3040468, 6238, 332824], [876593, 5909, 158614],
] as const;
const scope = { step: "repair", measure: "tokens", reason: "Repeated instructions are expensive", effect: "Read fewer tokens" } as const;
const success = ["begun", "candidate", "checked", "approved", "intent", "landed"];
const dirs: string[] = [];
afterEach(() => {
  for (const root of dirs.splice(0)) rmSync(root, { recursive: true, force: true });
});

function spend(journal: Journal, rows: readonly (readonly [number, number, number])[]) {
  rows.forEach(([input, output, ms], i) => {
    const key = "repair-" + i;
    journal.write({ e: "begin", key });
    journal.write({ e: "spent", key, label: key, item: "item" + i, phase: "Implement", answered: true, ms, waitMs: 0, prompt: 1,
      profile: { ms, toolMs: 0, requests: 1, lost: 0, tokens: { input, cached: 0, output }, first: input, peak: input, tools: {} } });
  });
}

const git = (cwd: string, ...args: string[]) => execFileSync("git", args, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
function put(dir: string, path: string, text: string) {
  mkdirSync(dirname(join(dir, path)), { recursive: true });
  writeFileSync(join(dir, path), text);
}

const source = "packages/spur/src/example.ts";
const test = "tests/unit/spur-example.test.ts";
function fixture() {
  const root = mkdtempSync(join(tmpdir(), "spur-chief-"));
  dirs.push(root);
  const checkout = join(root, "tack");
  const dir = join(root, "journal");
  const cwd = join(root, "project");
  mkdirSync(cwd);
  mkdirSync(checkout);
  mkdirSync(dir);
  const local = (...args: string[]) => git(checkout, ...args);
  local("init", "-q", "-b", "live");
  put(checkout, "packages/spur/package.json", '{"name":"@tack/spur"}');
  put(checkout, source, "export const words = 'repeat repeat';\n");
  local("add", ".");
  local("commit", "-qm", "start");
  local("branch", "trial");
  const head = () => local("rev-parse", "refs/heads/trial");
  const original = head();
  const target = { checkout, branch: "trial", check: 'test "$TACK_BASE" = "$(git rev-parse HEAD^)" && test -s packages/spur/src/example.ts' };
  let round = 0;
  async function run(options: {
    revision?: string | null; process?: string; from?: string; rows?: readonly (readonly [number, number, number])[];
    fault?: string; worker?: boolean; effort?: "medium"; agents?: number;
  } = {}) {
    const { fault, worker, from, rows = repairs, revision = original, agents = 4 } = options;
    const name = "run" + ++round;
    const journal = Journal.open(name, { dir, from, provider: "codex" });
    spend(journal, rows);
    const runtime = { process: options.process ?? name, revision, started: Date.now() + round };
    const seen = new Map<string, AgentCall>();
    const abort = new AbortController();
    if (fault === "cancel intent" || fault === "move candidate") {
      const write = journal.write.bind(journal);
      journal.write = (entry) => {
        write(entry);
        if (entry.e !== "chief_change" || entry.change.event !== "intent") return;
        if (fault === "cancel intent") abort.abort(new Error("stop now"));
        else {
          const ref = local("for-each-ref", "--format=%(refname)", "refs/heads/tack-chief");
          local("update-ref", ref, original, entry.change.sha!);
        }
      };
    }
    const sequence: string[] = [];
    const reviewing = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const base = happy();
    const answer = async (prompt: string, label: string) => {
      const call = seen.get(label)!;
      if (worker && label === "census-w2") return { summary: "", gaps_remaining: 1, items: [{ ...ITEM, slug: "other", title: "Other" }] };
      if (label === "chief-1") return { summary: "change", findings: [], report: "", change: scope };
      if (label.startsWith("change-")) {
        const tree = call.cwd!;
        put(tree, source, "export const words = 'repeat';\n");
        if (fault !== "no test") put(tree, test, "import { words } from '../../packages/spur/src/example';\nif (words !== 'repeat') throw Error();\n");
        if (fault === "scope") put(tree, "outside", "no");
        git(tree, "add", ".");
        git(tree, "commit", "-qm", "shorten repeated words");
        if (fault === "two commits") git(tree, "commit", "--allow-empty", "-qm", "extra");
        return { sha: git(tree, "rev-parse", "HEAD") };
      }
      if (label.startsWith("inspect-")) {
        const tree = call.cwd!;
        const sha = git(tree, "rev-parse", "HEAD");
        sequence.push("review begins");
        reviewing.resolve();
        if (worker) await finished.promise;
        if (fault === "cancel") abort.abort(new Error("stop now"));
        if (fault === "dirty") put(tree, source, "changed after check");
        if (fault === "moved") local("update-ref", "refs/heads/trial", local("commit-tree", "HEAD^{tree}", "-p", original, "-m", "other"), original);
        if (fault === "missing") return null;
        sequence.push("review ends");
        return { sha: fault === "stale" ? original : sha, correct: fault !== "wrong", preserved: fault !== "weaker", why: fault === "malformed" ? "" : "checked" };
      }
      if (label === "impl-other") {
        await reviewing.promise;
        sequence.push("worker completes");
        finished.resolve();
      }
      if (label.startsWith("deliver")) return { status: "ok", summary: "", merged: ["df-mp2", "other"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] };
      return base(prompt, label);
    };
    try {
      const result = await runSpur({ target: "T", backends: ["cpu"], max_waves: 3, optimize_rounds: 0, agents, chief_change: target,
        ...(options.effort && { effort: { code: options.effort } }) }, answer, {
        cwd, journal, runtime, conversations: true, signal: abort.signal, onCall: (call) => seen.set(call.label, call),
      });
      const changes = journal.written().flatMap((e) => e.e === "chief_change" ? [e.change] : []);
      return { ...result, name, changes, events: changes.map((c) => c.event), last: changes.at(-1), sequence,
        edits: result.calls.filter(({ label }) => label.startsWith("change-")), reviews: result.calls.filter(({ label }) => label.startsWith("inspect-")) };
    } finally {
      journal.close();
    }
  }
  return { target, dir, original, head, local, run };
}

describe("chief local changes", () => {
  it("requires explicit complete local authorization", () => {
    const { target } = fixture();
    for (const change of [null, {}, { ...target, check: " " }, { ...target, branch: "missing" }, { ...target, branch: "@{-1}" },
      { ...target, checkout: tmpdir() }, { ...target, checkout: join(target.checkout, "packages") }, { ...target, push: true }])
      expect(() => readSettings({ chief_change: change as typeof target })).toThrow();
    expect(readSettings({ chief_change: target }).chiefChange?.branch).toBe("trial");
  });

  it("uses the measured cohort, checks one exact commit and lets project dispatch progress during independent review", async () => {
    const w = fixture();
    expect([0, 1, 2].map((i) => repairs.reduce((sum, row) => sum + row[i]!, 0))).toEqual([61735786, 205274, 6238989]);
    const first = await w.run({ worker: true });
    expect(first.sequence).toEqual(["review begins", "worker completes", "review ends"]);
    expect(first.events).toEqual(success);
    expect(first.changes.map(({ seq }) => seq)).toEqual([1, 2, 3, 4, 5, 6]);
    expect(first.last).toMatchObject({ before: { n: 20, value: 3097053 }, sha: w.head(), original: w.original, request: scope });
    expect(w.local("rev-parse", "trial^")).toBe(w.original);
    expect(w.local("rev-parse", "live")).toBe(w.original);
    expect(w.local("branch", "--format=%(refname:short)")).toBe("live\ntrial");
    expect(w.local("worktree", "list", "--porcelain").match(/^worktree /gm)).toHaveLength(1);
    expect(first.value.landed).toContain("other");
    expect(first.edits).toHaveLength(1);
    expect(first.edits[0]!.opts.resume).toMatchObject({ child: "chief-1", say: first.edits[0]!.prompt });
    expect(first.reviews).toHaveLength(1);
    expect(first.reviews[0]!.opts).toMatchObject({ by: "rein", readOnly: true, cwd: first.edits[0]!.opts.cwd });
    expect(first.reviews[0]!.opts.resume).toBeUndefined();
    expect(first.reviews[0]!.prompt).toContain(w.head());
    expect(first.reviews[0]!.prompt).toContain("sandbox, approvals and budgets");
    expect(first.calls.find(({ label }) => label === "chief-1")!.opts.schema.properties).toHaveProperty("change");

    const revision = w.head();
    for (const options of [{ revision, process: first.name }, { revision: null }, { revision: w.original }]) {
      const pending = await w.run(options);
      expect(pending.events).toEqual([]);
      expect(pending.edits).toHaveLength(0);
      expect(pending.calls.find(({ label }) => label === "chief-1")!.prompt).toContain("3097053");
    }
    const changed = await w.run({ revision, effort: "medium" });
    expect(changed.events).toEqual(["active"]);
    const sample = await w.run({ revision, rows: [[2477642, 0, 100], [2477642, 0, 100]] });
    expect(sample.last?.after).toEqual({ n: 2, value: 2477642 });
    const kept = await w.run({ revision, from: sample.name, rows: [[2477642, 0, 100], [2477643, 0, 100], [2477643, 0, 100]] });
    expect(kept.last).toMatchObject({ id: first.last!.id, event: "kept", after: { n: 5, value: 2477642.4 } });
    expect(w.head()).toBe(revision);
  });

  it("reconciles a committed intent, rejects a reversal, then checks and reviews only the exact inverse above unrelated work", async () => {
    const w = fixture();
    const first = await w.run();
    expect(first.events).toEqual(success);
    const revision = w.head();
    // Simulate loss of the outcome line after the atomic Git transaction.
    const path = join(w.dir, first.name + ".jsonl");
    writeFileSync(path, readFileSync(path, "utf8").split("\n").filter((line) => !line.includes('"event":"landed"')).join("\n"));
    put(w.target.checkout, "other", "preserve this");
    w.local("add", "other");
    const expected = w.local("write-tree");
    w.local("read-tree", "trial");
    w.local("add", "other");
    const later = w.local("commit-tree", w.local("write-tree"), "-p", revision, "-m", "unrelated");
    w.local("read-tree", "live");
    w.local("update-ref", "refs/heads/trial", later, revision);
    const blocked = await w.run({ revision, fault: "weaker" });
    expect(blocked.events).toEqual(["landed", "active", "reverse", "reverting", "candidate", "checked", "reverse_failed"]);
    expect(w.head()).toBe(later);
    const reversed = await w.run({ revision });
    expect(reversed.events).toEqual(["reverse_failed", "reverting", "candidate", "checked", "approved", "intent", "landed"]);
    expect(reversed.edits).toHaveLength(0);
    expect(reversed.reviews).toHaveLength(1);
    expect(reversed.last).toMatchObject({ change: revision, undo: true, base: later, sha: w.head() });
    expect(w.local("rev-parse", "trial^")).toBe(later);
    expect(w.local("rev-parse", "trial^{tree}")).toBe(expected);
    expect((await w.run({ revision })).events).toEqual([]);
    const done = await w.run({ revision: w.head(), rows: [] });
    expect(done.events).toEqual(["reversed"]);
    expect(done.reviews).toHaveLength(0);
  });

  for (const fault of ["cancel intent", "move candidate"]) {
    it(`recovers an uncommitted intent without replaying it on ${fault}`, async () => {
      const w = fixture();
      if (fault === "cancel intent") await expect(w.run({ fault })).rejects.toThrow("stop now");
      else expect((await w.run({ fault })).events.at(-1)).toBe("intent");
      expect(w.head()).toBe(w.original);
      const next = await w.run({ rows: [] });
      expect(next.events).toEqual(["refused"]);
      expect(next.last?.detail).toContain("interrupted");
      expect(next.edits).toHaveLength(0);
      expect(w.head()).toBe(w.original);
    });
  }

  for (const fault of ["scope", "no test", "two commits", "check", "missing", "wrong", "weaker", "malformed", "stale", "dirty", "moved", "cancel"]) {
    it(`does not land on ${fault}`, async () => {
      const w = fixture();
      if (fault === "check") w.target.check = "exit 1";
      if (fault === "cancel") {
        await expect(w.run({ fault })).rejects.toThrow("stop now");
      } else {
        const result = await w.run({ fault });
        expect(result.last?.event).toBe("refused");
        expect(result.reviews).toHaveLength(["scope", "no test", "two commits", "check"].includes(fault) ? 0 : 1);
        expect(result.value.landed).toContain("df-mp2");
      }
      if (fault === "moved") expect(w.local("log", "-1", "--format=%s", "trial")).toBe("other");
      else expect(w.head()).toBe(w.original);
    });
  }

  it("refuses occupied targets and single-place runs and excludes concurrent owners", async () => {
    const w = fixture();
    const target = chiefTarget(w.target);
    const signal = new AbortController().signal;
    const first = await claim(target, w.dir, signal);
    await expect(claim(target, w.dir, signal)).rejects.toThrow("another running process");
    await first.release();
    // A dead local owner cannot strand the branch, even after a hard stop.
    const ref = "refs/tack/chief/" + target.key;
    const old = w.local("rev-parse", ref);
    const owner = JSON.parse(w.local("cat-file", "blob", old));
    put(w.dir, "stale", JSON.stringify({ ...owner, pid: 2147483647 }));
    w.local("update-ref", ref, w.local("hash-object", "-w", join(w.dir, "stale")), old);
    const reclaimed = await claim(target, w.dir, signal);
    expect(reclaimed.previous?.pid).toBe(2147483647);
    await reclaimed.release();
    expect((await w.run({ agents: 1 })).edits).toHaveLength(0);
    w.target.branch = "live";
    const result = await w.run();
    expect(result.edits).toHaveLength(0);
    expect(result.last?.detail).toContain("checked out");
    expect(w.head()).toBe(w.original);
  });

  it("counts complete items only and excludes work crossing a settings boundary", () => {
    const journal = Journal.open("r");
    const tuning = new Tuning({ journal, areaOf: () => "A", ended: (item) => item !== "open", said: { effort: false, rounds: false }, usualRounds: 2 });
    const spent = (item: string, step: string) => journal.write({ e: "spent", key: item, label: step, item, phase: "Review", ms: 100, waitMs: 0, prompt: 1, answered: true });
    journal.write({ e: "begin", key: "prior" });
    tuning.set({ rounds: [{ item: "all", rounds: 3 }] });
    spent("prior", "review");
    for (const item of ["prior", "open", "done"]) {
      for (const step of ["review", "repair"]) {
        journal.write({ e: "begin", key: item });
        spent(item, step);
      }
    }
    expect(tuning.cohort({ step: "review", measure: "repairs", area: "A" })?.sample).toEqual({ n: 1, value: 1 });
  });
});
