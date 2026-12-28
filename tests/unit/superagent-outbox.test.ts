/** What the superagent writes to GitHub: once, only while its task wants it, and never reviving a finished task. */
import { describe, expect, it } from "@rstest/core";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { mention, result } from "../superagent-fakes.ts";
import { pushed, REPO, superagent, worksAndReviews } from "../superagent-harness.ts";

const KEY = `${REPO}#1`;
const red = (sha: string) => ({ id: `branch-failed:main:${sha}`, source: "poll" as const, kind: "branch_failed" as const, repo: REPO, number: 0, isPr: false, actor: "dana", branch: "main", sha, body: "CI failed on `main`.", receivedAt: 0 });

describe("superagent: the outbox", () => {
  it("drops what a cancelled task still wanted to write, and the task stays cancelled", async () => {
    const t = superagent(worksAndReviews());
    t.tracker.failComments = true;
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.snapshot().effects.pending).toBe(1);
    await t.engine.cancel(KEY);
    expect(t.engine.snapshot().effects.pending).toBe(0);
    t.tracker.failComments = false;
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.comments()).toEqual([]);
    expect(t.engine.task(KEY)!.stage).toBe("cancelled");
    expect(t.engine.snapshot().effects.failed).toEqual([]);
  });

  it("does not revive a write that fails while its task is being cancelled", async () => {
    const t = superagent(worksAndReviews());
    t.tracker.writer.comment = async () => {
      await t.engine.cancel(KEY);
      throw new Error("GitHub is down");
    };
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.task(KEY)!.stage).toBe("cancelled");
    expect(t.engine.snapshot().effects.pending).toBe(0);
  });

  it("still posts a review whose task is done, and keeps the task done when it never gets through", async () => {
    const t = superagent(worksAndReviews());
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    const sha = t.openPull();
    t.tracker.down = true;
    await t.engine.intake([pushed(100, sha)]);
    await t.settle();
    expect(t.engine.task(`${REPO}#100`)!.stage).toBe("done");
    t.tracker.down = false;
    t.clock.t += 600_000;
    await t.settle(1);
    expect(t.tracker.kinds().filter((k) => k === "review")).toHaveLength(1);

    const u = superagent(() => ({ status: "completed", answer: result("ready", "Answered") }));
    u.tracker.down = true;
    await u.engine.intake([{ id: "opened:1", source: "poll", kind: "opened", repo: REPO, number: 1, isPr: false, actor: "erin", receivedAt: 0 }]);
    for (let i = 0; i < 12; i++) {
      await u.settle(1);
      u.clock.t += 600_000;
    }
    expect(u.engine.snapshot().effects.failed).toHaveLength(1);
    expect(u.engine.task(KEY)).toMatchObject({ stage: "done", lastError: "comment: GitHub is down" });
  });

  it("forgets the error of a write that got through on a retry", async () => {
    const t = superagent(worksAndReviews());
    t.tracker.failComments = true;
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    t.tracker.failComments = false;
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.comments()).toHaveLength(1);
    expect(t.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("looks for a comment and a review GitHub may have accepted before writing them again", async () => {
    const t = superagent(worksAndReviews());
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    await t.engine.idle();
    const write = t.tracker.writer.comment;
    t.tracker.writer.comment = async (...args) => {
      t.tracker.lostReceipts = 1;
      return write(...args);
    };
    await t.settle();
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.comments()).toHaveLength(1);
    const sha = t.openPull();
    await t.engine.intake([pushed(100, sha)]);
    t.tracker.lostReceipts = 1;
    await t.settle();
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.kinds().filter((k) => k === "review")).toHaveLength(1);
    expect(t.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("does the same after a crash between GitHub's answer and the store", async () => {
    const t = superagent(worksAndReviews());
    await t.engine.intake([mention(REPO, 1, 11)]);
    const put = t.store.effects.put.bind(t.store.effects);
    let crashed = false;
    t.store.effects.put = async (key, value) => {
      if (value.kind === "comment" && value.doneAt !== undefined) crashed = true;
      if (!crashed) await put(key, value);
    };
    await t.settle();
    expect(t.tracker.comments()).toHaveLength(1);
    await t.engine.stop();
    const again = superagent(worksAndReviews(), { stateDir: t.stateDir, store: new FileStore(t.path), tracker: t.tracker });
    await again.engine.start();
    await again.settle();
    expect(t.tracker.comments()).toHaveLength(1);
    expect(again.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("opens one issue for a red branch even when GitHub's answer is lost", async () => {
    const t = superagent(worksAndReviews(), { config: { pollIntervalMs: 1000 } });
    t.tracker.lostReceipts = 1;
    const sha = "a".repeat(40);
    for (let i = 0; i < 6; i++) {
      t.tracker.queue.push(red(sha)); // every poll reports it while it is red
      await t.settle(1);
      t.clock.t += 60_000;
    }
    expect(t.tracker.kinds().filter((k) => k === "issue")).toHaveLength(1);
    expect(t.engine.task(`${REPO}#500`)).toMatchObject({ origin: "ci", brokenSha: sha });
  });

  it("does not open another issue for a commit that stayed red for months, nor for a red commit after a blocked fix", async () => {
    const t = superagent(() => ({ status: "completed", answer: result("blocked", "Needs a new compiler.") }), { config: { pollIntervalMs: 1000 } });
    for (let day = 0; day < 40; day++) {
      t.tracker.queue.push(red("b".repeat(40)));
      await t.settle(day === 0 ? 4 : 1);
      t.clock.t += 24 * 3600_000;
    }
    t.tracker.queue.push(red("c".repeat(40)));
    await t.settle();
    expect(t.tracker.kinds().filter((k) => k === "issue")).toHaveLength(1);
  });

  it("stop() waits for the pass it interrupts", async () => {
    const t = superagent(worksAndReviews());
    let release!: () => void;
    let entered!: () => void;
    const inside = new Promise<void>((resolve) => (entered = resolve));
    const writes: string[] = [];
    t.tracker.writer.react = async () => {
      entered();
      await new Promise<void>((resolve) => (release = resolve));
      writes.push("react");
    };
    await t.engine.intake([mention(REPO, 1, 11)]);
    const tick = t.engine.tick();
    await inside;
    let stopped = false;
    const stop = t.engine.stop().then(() => (stopped = true));
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(stopped).toBe(false);
    release();
    await Promise.all([tick, stop]);
    expect(writes).toEqual(["react"]);
    expect(t.codex.opened).toHaveLength(0); // nothing is dispatched once stopping
    expect(t.engine.snapshot().effects.pending).toBe(0);
  });
});
