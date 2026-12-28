/** CI is a commit's whole result, asked of GitHub: one green suite, or an old "seen" mark, merges nothing. */
import { describe, expect, it } from "@rstest/core";
import { steps } from "../../packages/superagent/client/model.ts";
import type { Task, Trigger } from "../../packages/superagent/src/core/model.ts";
import { mention, superagentSnapshot } from "../superagent-fakes.ts";
import { pushed, REPO, superagent, worksAndReviews } from "../superagent-harness.ts";

const suite = (sha: string, state: "success" | "failure"): Trigger => ({ id: `checks:100:${sha}:${state}`, source: "webhook", kind: state === "success" ? "checks_passed" : "checks_failed", repo: REPO, number: 100, isPr: true, actor: "", sha, receivedAt: 0 });

/** A pushed fix, its pull request open, not reviewed yet. */
async function fixPushed(config: Record<string, unknown> = {}) {
  const t = superagent(worksAndReviews(), { config });
  await t.engine.intake([mention(REPO, 1, 11)]);
  await t.settle();
  const sha = t.openPull();
  const review = async () => {
    await t.engine.intake([pushed(100, sha)]);
    await t.settle();
  };
  const merges = () => t.tracker.kinds().filter((k) => k === "merge").length;
  return { ...t, sha, review, merges, fix: () => t.engine.task(`${REPO}#1`)! };
}

describe("superagent: CI and merging", () => {
  it("does not merge on one green suite while the commit's other checks run or fail, and merges when all passed", async () => {
    const t = await fixPushed();
    await t.review();
    expect(t.fix().approvedSha).toBe(t.sha);

    t.tracker.checksState.set(t.sha, "pending");
    await t.engine.intake([suite(t.sha, "success")]);
    await t.settle();
    expect(t.merges()).toBe(0);
    expect(t.fix()).toMatchObject({ stage: "waiting", waitingOn: "ci" });

    // The same event id comes back when the last suite passes: it was not used up.
    t.tracker.checksState.set(t.sha, "success");
    await t.engine.intake([suite(t.sha, "success")]);
    await t.settle();
    expect(t.fix().ci).toEqual({ sha: t.sha, state: "success" });
    expect(t.merges()).toBe(1);
  });

  it("starts a fix, not a merge, when a green suite hides a red one", async () => {
    const t = await fixPushed();
    await t.review();
    t.tracker.checksState.set(t.sha, "failure");
    await t.engine.intake([suite(t.sha, "success")]);
    expect(t.fix().ci).toEqual({ sha: t.sha, state: "failure" });
    expect(t.fix().stage).toBe("queued");
    await t.settle(1);
    expect(t.merges()).toBe(0);
  });

  it("does not merge a commit whose CI failed when its review comes back clean", async () => {
    const t = await fixPushed();
    // The fix was told of the failure and could not push anything new.
    t.tracker.checksState.set(t.sha, "failure");
    await t.engine.intake([suite(t.sha, "failure")]);
    await t.settle();
    await t.review();
    expect(t.fix().pushedSha).toBe(t.sha);
    expect(t.fix().approvedSha).toBe(t.sha);
    expect(t.merges()).toBe(0);
  });

  it("asks again right before the merge, and may merge later when CI is clear again", async () => {
    const t = await fixPushed({ reconcileMs: 1000 });
    t.tracker.checksState.set(t.sha, "success");
    const checks = t.tracker.checks.bind(t.tracker);
    let asked = 0;
    // Green when the merge is asked for, red by the time it is carried out.
    t.tracker.checks = async (repo, sha) => (++asked === 1 ? checks(repo, sha) : "failure");
    await t.review();
    expect(t.merges()).toBe(0);
    expect(t.fix().stage).toBe("waiting");
    t.tracker.checks = checks;
    t.clock.t += 60_000;
    await t.settle();
    expect(t.merges()).toBe(1);
  });

  it("takes a stored task that only knows ciSha as unknown: it asks GitHub", async () => {
    const t = await fixPushed({ reconcileMs: 1000, pollIntervalMs: 1000 });
    const { ci: _ci, ...task } = t.fix();
    await t.store.tasks.put(task.key, { ...task, approvedSha: t.sha, ciSha: t.sha } as Task);
    await t.store.triggers.put(`checks:100:${t.sha}:failure`, 1);
    t.tracker.checksState.set(t.sha, "failure");
    t.clock.t += 60_000;
    await t.settle(2);
    expect(t.merges()).toBe(0);
    expect(t.fix().ci).toEqual({ sha: t.sha, state: "failure" });
    expect(t.fix().ciSha).toBeUndefined();
  });

  it("survives GitHub not answering for a check: nothing merges and the pass goes on", async () => {
    const t = await fixPushed({ reconcileMs: 1000 });
    t.tracker.checks = async () => {
      throw new Error("fetch failed");
    };
    await t.review();
    t.clock.t += 60_000;
    await t.settle();
    expect(t.merges()).toBe(0);
    expect(t.engine.health.tickError).toBeUndefined();
  });

  it("shows checks as passed only when they passed", () => {
    const now = Date.now();
    const task = { ...superagentSnapshot(now).tasks[0]!, waitingOn: "human" as const };
    const checks = (patch: Partial<Task>) => steps({ ...task, ...patch }, now)[3]!;
    expect(checks({ ci: { sha: task.pushedSha!, state: "success" } })).toMatchObject({ status: "completed", elapsed: "passed on 57a7301" });
    expect(checks({ ci: { sha: task.pushedSha!, state: "failure" } })).toMatchObject({ status: "failed", elapsed: "failed on 57a7301" });
    expect(checks({ ciSha: task.pushedSha! })).toMatchObject({ status: "skipped", elapsed: "no result reported" });
  });
});
