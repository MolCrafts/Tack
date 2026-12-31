/** `tack spur profile`: what an agent measures of itself, what the journal keeps of it, and what is read out of that. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Meter } from "../../packages/codex/src/meter.ts";
import { detailOf } from "../../packages/devkit/src/activity.ts";
import type { AgentProfile } from "../../packages/devkit/src/index.ts";
import { Calls } from "../../packages/spur/src/loop/calls.ts";
import { Journal, latest, readJournal, markJournalResumed, type Written } from "../../packages/spur/src/loop/journal.ts";
import { Places } from "../../packages/spur/src/loop/places.ts";
import { profileOf, renderProfile } from "../../packages/spur/src/profile.ts";

const total = (input: number, cached: number, output: number) => ({ totalTokens: input + output, inputTokens: input, cachedInputTokens: cached, outputTokens: output, reasoningOutputTokens: 0 });
const command = (id: string, line: string, more = {}) => ({ type: "commandExecution", id, command: line, exitCode: 0, aggregatedOutput: null, durationMs: null, ...more }) as never;

describe("the name of a command in a profile", () => {
  it("is the program that does the work and what it was told, never an argument", () => {
    const cases: [string, string][] = [
      ["bash -lc 'cd /w && git status --short && uv run pytest tests/test_cli.py -q'", "uv run pytest"],
      ["uv run --extra dev ruff check src", "uv run ruff check"],
      ["npm run build --workspaces", "npm run build"],
      ["python3 -m pytest -k secret", "python3 -m pytest"],
      ["timeout 60 npm test", "timeout npm test"],
      ["rg -n token src | head", "rg"],
      ["git diff dev --stat", "git diff"],
      ["ref=$(molq job submit c4 --spec @-); molq job wait --ref \"$ref\" --timeout 600", "molq job wait"],
      ["python3 /tmp/private-name.py --password x", "python3"],
      ["cd /tmp", "cd"],
      ["/w/env/check.sh quick", "check.sh quick"],
      ["cd /w && /w/env/check.sh run bash -c 'sed -n 1,9p a.py; npm run build'", "npm run build"],
      ["/w/env/check.sh run bash -c 'rg '\\''const secret'\\'' src'", "rg"],
      ["bash -lc \"python3 - <<'PY'\nimport os\nnpm = 1\nPY\nls\"", "python3"],
      ["export TMPDIR=\"/tmp/x y\"; /w/env/check.sh run bash -c 'cd /w; git diff dev'", "git diff"],
      ["/w/env/check.sh run python -m pytest tests -q", "check.sh run python -m pytest"],
      ["cat > a.ts <<EOF\nconst secret = 1;\nexport { secret };\nEOF", "cat"],
    ];
    for (const [line, name] of cases) expect([line, detailOf(line)]).toEqual([line, name]);
  });
});

describe("the meter of an agent", () => {
  it("tells the model's time from that of commands, and counts overlapping commands once", () => {
    let now = 0;
    const meter = new Meter(() => now);
    now = 10;
    meter.item("started", command("a", "uv run pytest"));
    now = 20;
    meter.item("started", command("b", "rg x"));
    now = 30;
    meter.item("completed", command("a", "uv run pytest", { exitCode: 1, aggregatedOutput: "12345", durationMs: 20 }));
    now = 40;
    meter.item("completed", command("b", "rg x", { durationMs: 20 }));
    now = 100;
    // Cut off while this one runs.
    meter.item("started", command("c", "uv run pytest"));
    now = 160;
    const { ms, toolMs, tools } = meter.profile();
    expect({ ms, toolMs }).toEqual({ ms: 160, toolMs: 90 });
    expect(tools).toEqual({ "uv run pytest": { calls: 2, failed: 1, ms: 80, chars: 5 }, rg: { calls: 1, failed: 0, ms: 20, chars: 0 } });
  });

  it("counts what this agent used, each request once, and nothing of the conversation it goes on in", () => {
    const meter = new Meter(() => 0);
    const usage = [
      { total: total(1100, 900, 50), last: total(100, 80, 10) },
      { total: total(1100, 900, 50), last: total(100, 80, 10) },
      { total: total(1300, 1050, 70), last: total(200, 150, 20) },
    ];
    for (const one of usage) meter.usage(one as never);
    meter.lost();
    expect(meter.profile()).toMatchObject({ requests: 2, lost: 1, first: 100, peak: 200, tokens: { input: 300, cached: 230, output: 30 } });
  });
});

const profile: AgentProfile = { ms: 600_000, toolMs: 400_000, requests: 4, lost: 0, first: 10_000, peak: 40_000, tokens: { input: 100_000, cached: 80_000, output: 2_000 }, tools: { "molq job wait": { calls: 1, failed: 0, ms: 300_000, chars: 10 }, "uv run pytest": { calls: 3, failed: 2, ms: 100_000, chars: 900 } } };

describe("a run's journal", () => {
  it("keeps what each agent cost, with an answer or without", async () => {
    const dir = mkdtempSync(join(tmpdir(), "spur-profile-"));
    const journal = Journal.open("one", { dir });
    const asked: string[] = [];
    const calls = new Calls({
      journal, places: new Places(1), log: () => {}, wait: async () => {}, signal: new AbortController().signal,
      effort: () => undefined, queued: () => {}, first: () => false, onFatal: () => {},
      call: async (request) => {
        asked.push(request.label);
        request.profiled?.(profile);
        if (asked.length === 1) throw new Error("gone");
        return { ok: true };
      },
    });
    await calls.step("do it", { label: "impl-a", phase: "Implement", item: "a", schema: {} }, "a/0/impl-a");
    journal.close();
    const spent = readJournal(dir, "one").filter((entry) => entry.e === "spent");
    expect(spent).toMatchObject([
      { key: "a/0/impl-a", label: "impl-a", item: "a", answered: false, prompt: 5, profile },
      { label: "impl-a", answered: true, profile },
    ]);
    // Carried on, it is still there, and the answer still counts.
    const next = Journal.open("two", { dir, from: "one" });
    expect(next.answer("a/0/impl-a")?.value).toEqual({ ok: true });
    expect(next.past().calls).toBe(2);
    next.close();
    expect(profileOf(readJournal(dir, "two")).whole).toMatchObject({ agents: 2, unanswered: 1, requests: 8 });
  });

  it("is found by the name of any run it carries on, also when it names itself", () => {
    const dir = mkdtempSync(join(tmpdir(), "spur-profile-"));
    Journal.open("one", { dir }).close();
    markJournalResumed(dir, "one", "two");
    // It starts with all that the first one says, its own name included.
    Journal.open("two", { dir, from: "one" }).close();
    expect(["one", "two", "none"].map((run) => latest(dir, run))).toEqual(["two", "two", "none"]);
  });

  const at = (minute: number) => new Date(Date.UTC(2026, 11, 31, 0, minute)).toISOString();
  const spent = (minute: number, label: string, ms: number, more = {}): Written => ({ at: at(minute), e: "spent", key: `a/0/${label}`, label, phase: "Implement", item: "a", answered: true, ms, waitMs: 60_000, prompt: 100, profile, ...more });

  it("says per step, item, command and job where time and tokens went", () => {
    const job = { at: at(9), slug: "a", phase: "Implement", taskClass: "build" as const, jobRef: "j1", requested: {} as never, queueS: 60, runS: 120, outcome: "failed" as never };
    const p = profileOf([
      { at: at(0), e: "run", run: "one" },
      { at: at(0), e: "begin", key: "a/0/impl-a" },
      { at: at(9), e: "resource", sample: job },
      { at: at(9), e: "resource", sample: job },
      spent(10, "impl-a", 600_000),
      spent(30, "review-a", 600_000, { answered: false }),
      { at: at(30), e: "begin", key: "a/0/review-a" },
      { at: at(40), e: "settled", settled: { slug: "a", outcome: "merged", wave: 1, note: {} } as never },
    ]);
    expect(p.items).toMatchObject([{ name: "a", outcome: "merged", agents: 2, unanswered: 1, wallMin: 30, idleMin: 10, waitMin: 2 }]);
    expect(p.steps.map(({ name, minutes, jobMin }) => ({ name, minutes, jobMin }))).toEqual([{ name: "impl", minutes: 10, jobMin: 5 }, { name: "review", minutes: 10, jobMin: 5 }]);
    expect(p.tools[0]).toEqual({ name: "molq job wait", calls: 2, failed: 0, ms: 600_000, chars: 20 });
    expect(p.jobs).toEqual([{ kind: "build", jobs: 1, failed: 1, queueMin: 1, runMin: 2 }]);
    expect(p.going).toEqual(["a/0/review-a"]);
    const text = renderProfile(p);
    expect(text).toContain("the model 33%, commands and tools 67% (following jobs 50%)");
    expect(text).toContain("200k read (80% from the cache, 40k new)");
  });

  it("has the times of agents that say nothing about their inside, and of none that a restart cut off", () => {
    const p = profileOf([
      { at: at(0), e: "run", run: "one" },
      { at: at(1), e: "begin", key: "a/0/impl-a" },
      spent(6, "impl-a", 300_000, { profile: undefined }),
      { at: at(6), e: "begin", key: "a/0/review-a" },
      { at: at(7), e: "run", run: "two", from: "one" },
    ]);
    expect(p).toMatchObject({ untold: 1, going: [], steps: [{ name: "impl", minutes: 5, agents: 1 }], items: [{ name: "a" }] });
    expect(renderProfile(p)).toContain("only their times count");
  });
});
