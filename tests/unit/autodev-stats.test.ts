/** `tack autodev stats` and `slot`: where a run's time went, and the host's build slots it waits for. */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RunView } from "../../packages/autodev/src/runs.ts";
import { readSlotLog, withSlot } from "../../packages/autodev/src/slot.ts";
import { renderStats, runStats, together } from "../../packages/autodev/src/stats.ts";

const at = (minute: number) => new Date(Date.UTC(2026, 11, 25, 0, minute)).toISOString();

describe("autodev run statistics", () => {
  it("reports agents at once, time per step, and what items waited for", () => {
    const call = (seq: number, label: string, from: number, to?: number, outcome: "completed" | "failed" = "completed") => ({ seq, label, childId: `c${seq}`, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : outcome });
    const log = (minute: number, text: string) => ({ at: at(minute), kind: "log" as const, text });
    const run: RunView = {
      id: "r", name: "autodev", description: "", phases: [], status: "running", startedAt: at(0),
      agents: [call(1, "impl-a", 0, 10), call(2, "impl-b", 0, 20, "failed"), call(3, "verify-a", 10, 14), call(4, "deliver-w1", 14, 20), call(5, "impl-c", 20)],
      lines: [log(2, "waiting c: a is changing src/mod.rs"), log(3, "waiting d: a is changing src/mod.rs"), log(14, "a: green (cpu 2.00x faster than oracle)"), log(20, "merged a (round 1)"), log(20, "writing c: 1/3 places taken")],
    };
    const use = { cwd: "/w", command: "cargo build" };
    const slots = [{ ...use, at: at(5), waitedS: 60, ranS: 600, exit: 0 }, { ...use, at: at(6), waitedS: 180, ranS: 300, exit: 1 }, { ...use, at: at(-90), waitedS: 9999, ranS: 1, exit: 0 }];
    const stats = runStats(run, slots, Date.parse(at(30)));
    expect(stats.agents).toEqual({ started: 5, failed: 1, average: 1.7, lastHour: 1.7, callMin: 10, peak: 2, now: 1 });
    expect(stats.items).toEqual({ merged: 1, mergedPerHour: 2, retries: 0 });
    expect(stats.steps[0]).toMatchObject({ step: "impl", calls: 3, running: 1, failed: 1, totalMin: 40 });
    expect(stats.files).toMatchObject({ count: 2, still: 1, totalMin: 45, hot: [{ path: "src/mod.rs", items: 2 }] });
    expect(stats.merge).toMatchObject({ count: 1, medianMin: 6 });
    // The use from before the run is another run's.
    expect(stats.builds).toMatchObject({ count: 2, totalMin: 4, ranMin: 15, averageAtOnce: 0.5, failed: 1 });
    expect(renderStats(stats)).toContain("waiting now 1");
  });

  it("adds up what each feature cost its agents, every attempt included, and what the run cost per feature", () => {
    const call = (label: string, from: number, to?: number) => ({ seq: 0, label, childId: label, startedAt: at(from), ...(to !== undefined && { endedAt: at(to) }), outcome: to === undefined ? ("running" as const) : ("completed" as const) });
    const log = (minute: number, text: string) => ({ at: at(minute), kind: "log" as const, text });
    const run: RunView = {
      id: "r", name: "autodev", description: "", phases: [], status: "running", startedAt: at(0),
      agents: [
        call("census-w1", 0, 5),
        call("research-pair", 5, 10), call("impl-pair", 10, 30), call("verify-pair-r1", 30, 35), call("review-pair", 35, 38), call("impl-pair", 38, 45),
        call("research-pair-dpd", 5, 15), call("impl-pair-dpd", 15, 45), call("port-pair-dpd-cuda", 45, 55),
        call("impl-kept", 20), call("deliver-w1", 55, 60),
      ],
      lines: [log(60, "merged pair (round 1)"), log(60, "merged pair-dpd (round 1)")],
    };
    const { features } = runStats(run, [], Date.parse(at(60)));
    // pair-dpd is not counted as an attempt of pair.
    expect(features.merged).toEqual([{ slug: "pair-dpd", agentMin: 50, agents: 3, elapsedMin: 55 }, { slug: "pair", agentMin: 40, agents: 5, elapsedMin: 55 }]);
    expect(features).toMatchObject({ averageAgentMin: 45, averageAgents: 4, averageElapsedMin: 55, allInAgentMin: 70, unfinished: { items: 1, agentMin: 40 } });
    expect(renderStats(runStats(run, [], Date.parse(at(60))))).toContain("agent time per feature: 45 min on average");
    // Two runs side by side: twice the agents at once, twice the features.
    const other = { ...run, id: "s", lines: run.lines.map((line) => ({ ...line, text: line.text.replace("pair", "bond") })), agents: run.agents.map((agent) => ({ ...agent, label: agent.label.replace("pair", "bond") })) };
    const both = runStats(together([run, other]), [], Date.parse(at(60)));
    expect(both.agents.average).toBeCloseTo(2 * runStats(run, [], Date.parse(at(60))).agents.average, 0);
    expect(both.items.merged).toBe(4);
  });
});

describe("autodev build slots", () => {
  const err: string[] = [];
  const ctx = { err: (text: string) => void err.push(text) };

  it("runs at most n commands at once, passes the exit code on, and records wait and run time", async () => {
    const dir = mkdtempSync(join(tmpdir(), "slots-"));
    const trace = join(dir, "trace");
    writeFileSync(trace, "");
    const job = (exit: number) => withSlot(["--slots", "1", "--dir", dir, "--", "bash", "-c", `echo in >> ${trace}; sleep 0.3; echo out >> ${trace}; exit ${exit}`], ctx);
    expect((await Promise.all([job(0), job(3)])).sort()).toEqual([0, 3]);
    expect(readFileSync(trace, "utf8")).toBe("in\nout\nin\nout\n");
    const log = readSlotLog(dir);
    expect(log.map((use) => use.exit).sort()).toEqual([0, 3]);
    expect(Math.max(...log.map((use) => use.waitedS))).toBeGreaterThan(0);
    expect(err.join("")).toContain("all 1 slots are taken, waiting");
  });

  it("refuses a call without a command or with a bad option", async () => {
    expect(await withSlot(["--slots", "2"], ctx)).toBe(2);
    expect(await withSlot(["--slots", "0", "--", "true"], ctx)).toBe(2);
    expect(await withSlot(["--jobs", "2", "--", "true"], ctx)).toBe(2);
  });
});
