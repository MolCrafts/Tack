/** One real local ref transaction and its next process, with scripted agents. */
import { afterEach, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { existsSync, linkSync, mkdirSync, mkdtempSync, readFileSync, rmSync, watch, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentCall } from "../../packages/spur/src/core/engine.ts";
import { chiefTarget, claim } from "../../packages/spur/src/loop/chief-git.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";
import { lastly } from "../../packages/spur/src/loop/lastly.ts";
import { lifecycle } from "../../packages/spur/src/loop/lifecycle.ts";
import { landings } from "../../packages/spur/src/loop/merged.ts";
import { merging } from "../../packages/spur/src/loop/merging.ts";
import { openRun, type Queued } from "../../packages/spur/src/loop/run.ts";
import type { Trunk } from "../../packages/spur/src/loop/trunk.ts";
import type { Args } from "../../packages/spur/src/loop/settings.ts";
import { Tuning } from "../../packages/spur/src/loop/tuning.ts";
import { happy, ITEM, mattersOf, NO_GIT, NOTHING_LEFT, runSpur, settingsOf } from "../spur-loop.ts";
import { local } from "../../packages/spur/src/backlog/local.ts";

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
      profile: { ms, toolMs: 0, requests: input + output ? 1 : 0, lost: 0, tokens: { input, cached: 0, output }, first: input, peak: input, tools: {} } });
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
  // Only the disposable repository supplies the fixture identity and hooks.
  local("config", "--local", "user.name", "t");
  local("config", "--local", "user.email", "t@t");
  const hooks = join(checkout, ".git", "hooks");
  local("config", "--local", "core.hooksPath", hooks);
  const hook = (name: string, body: string) => writeFileSync(join(hooks, name), "#!/bin/sh\n" + body + "\n", { mode: 0o755 });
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
    args?: Args; decision?: boolean; fault?: string; worker?: "check" | "review"; effort?: "medium"; agents?: number;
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
    const editing = Promise.withResolvers<void>();
    const reviewing = Promise.withResolvers<void>();
    const finished = Promise.withResolvers<void>();
    const base = happy();
    const answer = async (prompt: string, label: string) => {
      const call = seen.get(label)!;
      if ((worker || options.decision) && label === "census-w2") return { summary: "", gaps_remaining: 1, items: [{ ...ITEM, slug: "other", title: "Other" }] };
      if (label === "chief-1") return { summary: "change", findings: [], report: "", change: scope };
      if (label.startsWith("change-")) {
        const tree = call.cwd!;
        if (options.decision) {
          sequence.push("edit begins");
          editing.resolve();
          await finished.promise;
          sequence.push("edit resumes");
        }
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
        if (worker === "review") await finished.promise;
        if (fault === "cancel") abort.abort(new Error("stop now"));
        if (fault === "dirty") put(tree, source, "changed after check");
        if (fault === "moved") local("update-ref", "refs/heads/trial", local("commit-tree", "HEAD^{tree}", "-p", original, "-m", "other"), original);
        if (fault === "missing") return null;
        sequence.push("review ends");
        return { sha: fault === "stale" ? original : sha, correct: fault !== "wrong", preserved: fault !== "weaker", why: fault === "malformed" ? "" : "checked" };
      }
      if (options.decision && label === "impl-other" && !sequence.includes("decision")) {
        await editing.promise;
        return { status: "blocked", summary: "A or B", waits_for: ["owner"] };
      }
      if (options.decision && label.startsWith("lead-") && mattersOf(prompt).some(({ kind }) => kind === "stuck")) {
        sequence.push("decision");
        return { rulings: mattersOf(prompt).map(({ id }) => ({ id, decision: "go_on", text: "use approach B" })) };
      }
      if (options.decision && label === "impl-other") {
        sequence.push("item resumes");
        finished.resolve();
      }
      if (worker === "check" && label === "impl-other") {
        const checking = join(checkout, ".git", "checking");
        await new Promise<void>((resolve) => {
          const watcher = watch(join(checkout, ".git"), ready);
          function ready() {
            if (!existsSync(checking)) return;
            watcher.close();
            resolve();
          }
          ready();
        });
        sequence.push("worker completes during check");
        put(checkout, ".git/finished", "done");
      }
      if (worker === "review" && label === "impl-other") {
        await reviewing.promise;
        sequence.push("worker completes");
        finished.resolve();
      }
      if (label.startsWith("deliver")) return { status: "ok", summary: "", merged: ["df-mp2", "other"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] };
      return base(prompt, label);
    };
    try {
      const result = await runSpur({ target: "T", backends: ["cpu"], max_waves: 3, agents, chief_change: target, ...options.args,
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
  return { target, dir, original, head, local, run, hook };
}

describe("chief local changes", () => {
  it("requires explicit complete local authorization", () => {
    const { target } = fixture();
    for (const change of [null, {}, { ...target, check: " " }, { ...target, branch: "missing" }, { ...target, branch: "@{-1}" },
      { ...target, checkout: tmpdir() }, { ...target, checkout: join(target.checkout, "packages") }, { ...target, push: true }])
      expect(() => settingsOf({ chief_change: change as typeof target })).toThrow();
    expect(settingsOf({ chief_change: target }).chiefChange?.branch).toBe("trial");
  });

  it("uses the measured cohort, checks one exact commit and lets project dispatch progress during independent review", async () => {
    const w = fixture();
    expect([0, 1, 2].map((i) => repairs.reduce((sum, row) => sum + row[i]!, 0))).toEqual([61735786, 205274, 6238989]);
    const first = await w.run({ worker: "review" });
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

  it("lets project work finish while the configured check is running", async () => {
    const w = fixture();
    // The check cannot pass until the independent worker acknowledges it.
    w.target.check += ` && node -e '
      const fs = require("node:fs");
      const dir = require("node:child_process").execFileSync("git", ["rev-parse", "--git-common-dir"], { encoding: "utf8" }).trim();
      const watcher = fs.watch(dir, () => { if (fs.existsSync(dir + "/finished")) watcher.close() });
      fs.writeFileSync(dir + "/checking", "ready");
    '`;
    const result = await w.run({ worker: "check" });
    expect(result.sequence).toEqual(["worker completes during check", "review begins", "review ends"]);
    expect(result.events).toEqual(success);
    expect(result.value.landed).toContain("other");
  });

  it("resumes a parked project item through its lead during the edit", async () => {
    const result = await fixture().run({ decision: true });
    expect(result.sequence).toEqual(["edit begins", "decision", "item resumes", "edit resumes", "review begins", "review ends"]);
    const decision = result.calls.find(({ prompt, label }) => label.startsWith("lead-") && prompt.includes("(stuck)"))!;
    expect(decision.opts.readOnly).toBe(true);
    // The chief's own conversation is busy with the edit.
    expect(decision.opts.resume?.child).not.toBe("chief-1");
    expect(decision.prompt).toContain("A or B");
    expect(result.calls.findLast(({ label }) => label === "impl-other")!.prompt).toContain("use approach B");
    expect(result.value.landed).toContain("other");
    expect(result.events).toEqual(success);
  });

  it("refuses to edit without a configured identity", async () => {
    const w = fixture();
    w.local("config", "--local", "user.name", "");
    const result = await w.run();
    expect(result.last?.detail).toContain("git knows no name");
    expect(result.edits).toHaveLength(0);
    expect(w.head()).toBe(w.original);
  });

  it("runs checkout preparation and mandatory commit hooks in both directions and verifies the committed inverse", async () => {
    const w = fixture();
    w.hook("post-checkout", "touch \"$(git rev-parse --git-dir)/prepared\"");
    const prepared = 'test -f "$(git rev-parse --git-dir)/prepared" || exit 1';
    w.hook("pre-commit", prepared);
    expect((await w.run()).events).toEqual(success);
    const revision = w.head();
    w.hook("pre-commit", prepared + "\necho rejected-by-hook >&2\nexit 1");
    const failed = await w.run({ revision });
    expect(failed.events).toEqual(["active", "reverse", "reverting", "reverse_failed"]);
    expect(failed.last?.detail).toContain("rejected-by-hook");
    expect(failed.reviews).toHaveLength(0);
    expect(w.head()).toBe(revision);
    w.hook("pre-commit", prepared + "\necho changed >> " + source + "\ngit add " + source);
    const altered = await w.run({ revision });
    expect(altered.last?.detail).toContain("not the exact inverse");
    expect(altered.reviews).toHaveLength(0);
    expect(w.head()).toBe(revision);
    w.hook("pre-commit", prepared);
    expect((await w.run({ revision })).last?.event).toBe("landed");
    expect(w.local("rev-parse", "trial^{tree}")).toBe(w.local("rev-parse", "live^{tree}"));
  });

  it("defers both keep and reversal under different workload, execution and acceptance settings", async () => {
    const w = fixture();
    expect((await w.run()).events).toEqual(success);
    const revision = w.head();
    const cheaper = repairs.map(() => [100, 10, 100] as const);
    for (const args of [{ require_perf: true }, { compute: { enabled: false } }, { backends: ["cpu", "cuda"] }, { law: "Additional acceptance requirements" }]) {
      for (const rows of [cheaper, repairs]) {
        const pending = await w.run({ revision, args, rows });
        expect(pending.events).toEqual(["active"]);
        expect(pending.last?.after).toBeUndefined();
        expect(w.head()).toBe(revision);
      }
    }
    expect((await w.run({ revision, rows: cheaper })).last?.event).toBe("kept");
  });

  it("counts only recorded token usage on both sides of the comparison", async () => {
    const w = fixture();
    const same = [3097053, 0, 100] as const;
    const rows = [same, same, same, same, [0, 0, 100]] as const;
    expect((await w.run({ rows })).edits).toHaveLength(0);
    expect((await w.run()).events).toEqual(success);
    const revision = w.head();
    const partial = await w.run({ revision, rows });
    expect(partial.events).toEqual(["active", "sample"]);
    expect(partial.last?.after).toEqual({ n: 4, value: 3097053 });
    const completed = await w.run({ revision, rows: [same] });
    expect(completed.changes.find(({ event }) => event === "reverse")?.after).toEqual({ n: 5, value: 3097053 });
    expect(completed.last?.event).toBe("landed");
  });

  for (const failure of ["resolve", "unlink", "release"]) {
    it(`recovers a terminal decision after an interrupted ${failure} with the earlier journal expired`, async () => {
      const w = fixture();
      const first = await w.run();
      const key = first.last!.key;
      const pin = join(w.dir, ".chief-" + key);
      const ref = "refs/tack/chief/" + key;
      rmSync(join(w.dir, first.name + ".jsonl"));
      // Reject exactly one transaction. The pin must exist until the
      // terminal receipt is committed and be gone before ownership ends.
      w.hook("reference-transaction", `
        test "$1" = prepared || exit 0
        while read old new ref; do
          test "$ref" = "${ref}" || continue
          data=$(git cat-file blob "$new")
          echo "$data" | grep -q '"last":"run2"' || continue
          if echo "$data" | grep -q '"pid":0,'; then op=release; else op=resolve; fi
          test "$op" = ${failure === "resolve" ? "resolve" : "release"} || continue
          if test -f "${pin}"; then echo pinned; else echo unpinned; fi > "${w.dir}/boundary"
          exit 1
        done`);
      const revision = w.head();
      await expect(w.run({ revision, rows: repairs.map(() => [10, 10, 100]) })).rejects.toThrow();
      expect(readFileSync(join(w.dir, "boundary"), "utf8").trim()).toBe(failure === "resolve" ? "pinned" : "unpinned");
      w.hook("reference-transaction", "exit 0");
      const old = w.local("rev-parse", ref);
      const receipt = JSON.parse(w.local("cat-file", "blob", old));
      if (failure !== "resolve") {
        expect(receipt.last).toBe("run2");
        expect(receipt.landed).toBeUndefined();
        // Model a process death on either side of the unlink, with
        // the same committed receipt and no release.
        if (failure === "unlink") linkSync(join(w.dir, "run2.jsonl"), pin);
        put(w.dir, "dead", JSON.stringify({ ...receipt, pid: 2147483647 }));
        w.local("update-ref", ref, w.local("hash-object", "-w", join(w.dir, "dead")), old);
      } else {
        // Even the second journal name can expire before recovery.
        rmSync(join(w.dir, "run2.jsonl"));
      }
      const next = await w.run({ revision, rows: [] });
      expect(next.calls.find(({ label }) => label === "chief-1")!.prompt).toContain(first.last!.id + " kept");
      expect(existsSync(pin)).toBe(false);
      expect(w.head()).toBe(revision);
      const later = await w.run({ revision, rows: [] });
      expect(later.calls.find(({ label }) => label === "chief-1")!.prompt).toContain(first.last!.id + " kept");
    });
  }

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
    const mismatch = await w.run({ revision, args: { require_perf: true } });
    expect(mismatch.events).toEqual(["reverse_failed"]);
    expect(mismatch.reviews).toHaveLength(0);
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
    await expect(first.resolve("stale")).rejects.toThrow();
    await expect(first.release()).rejects.toThrow();
    await expect(claim(target, w.dir, signal)).rejects.toThrow("another running process");
    await reclaimed.release();
    expect((await w.run({ agents: 1 })).edits).toHaveLength(0);
    w.target.branch = "live";
    const result = await w.run();
    expect(result.edits).toHaveLength(0);
    expect(result.last?.detail).toContain("checked out");
    expect(w.head()).toBe(w.original);
  });

  it("waits through a failed suite, breaker and repair until the replacement merge passes", async () => {
    const journal = Journal.open("suite");
    let green = false;
    const trunk = {
      green: async () => undefined, head: async () => green ? "fixed" : "bad", direct: async () => [],
      test: async () => ({ ok: green, output: green ? "" : "test failed" }), suiteTree: async () => "/suite",
    } as unknown as Trunk;
    const run = await openRun({
      runId: "suite", signal: new AbortController().signal, ending: new AbortController().signal,
      phase() {}, log() {}, fact() {}, receive() {}, cancel() {},
      call: async ({ label }) => label.startsWith("culprits-")
        ? { cause: "branches", summary: "bad", culprits: [{ slug: "c", why: "repair it" }] }
        : { branch: "dev" },
    }, { settings: settingsOf({ backends: ["cpu"], compute: { enabled: false }, merge: { check: "quick", suites: ["full"] } }), repository: { ...NO_GIT, contains: async (commit, merge) => commit === merge }, journal, trunk: () => trunk, wait: async () => {}, cwd: tmpdir(), backlog: local, finisher: NOTHING_LEFT, measures: () => undefined });
    if ("stopped" in run) throw Error("setup failed");
    const items = lifecycle(run);
    const merges = merging(run, items, landings(run, items), lastly(run));
    const sample = () => run.tuning.cohort({ step: "review", measure: "repairs" })?.sample;
    const spent = (item: string, label: string) => {
      journal.write({ e: "begin", key: item });
      journal.write({ e: "spent", key: item, label, item, phase: "Review", ms: 100, waitMs: 0, prompt: 1, answered: true });
    };
    for (const slug of ["a", "b", "c"]) {
      spent(slug, "review-" + slug);
      run.settled.push({ slug, outcome: "merged", wave: 1, note: {} });
    }
    const item = { ...ITEM, slug: "c", kind: "capability" } as const;
    const entry: Queued = {
      task: { item, round: 1, touches: [], rewrites: [] }, work: { item, required: ["cpu"] },
      done: { slug: "c", kind: item.kind, branch: "spur/c", merge: "bad", closes: [], evidence: [] },
    };
    run.untested.set("c", entry);
    expect(sample()).toEqual({ n: 2, value: 0 });
    await merges.suiteRound(trunk);
    expect(run.breakers.map(({ entry }) => entry.done.slug)).toEqual(["c"]);
    run.untested.delete("c");
    expect(sample()?.n).toBe(2);
    run.breakers.shift();
    run.knownRed.set("c", ["test"]);
    expect(sample()?.n).toBe(2);
    run.knownRed.clear();
    run.settled.push({ slug: "c", outcome: "in_progress", wave: 2, note: {} });
    spent("c", "repair-c");
    expect(sample()?.n).toBe(2);
    run.settled.push({ slug: "c", outcome: "merged", wave: 2, note: {} });
    entry.done.merge = "fixed";
    run.untested.set("c", entry);
    expect(sample()?.n).toBe(2);
    green = true;
    await merges.suiteRound(trunk);
    await Promise.all(run.running);
    expect(sample()).toEqual({ n: 3, value: 1 / 3 });
  });

  it("counts complete items only and excludes work crossing a settings boundary", () => {
    const journal = Journal.open("r");
    const tuning = new Tuning({ journal, areaOf: () => "A", ended: (item) => item !== "open", proven: () => true, said: { effort: false, rounds: false }, usualRounds: 2 });
    const spent = (item: string, step: string) => journal.write({ e: "spent", key: item, label: step, item, phase: "Review", ms: 100, waitMs: 0, prompt: 1, answered: true });
    journal.write({ e: "begin", key: "prior" });
    expect(tuning.cohort(scope)?.sample.n).toBe(0);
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
