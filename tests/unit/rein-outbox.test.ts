/** What the rein writes to GitHub: once, only while its task wants it, and never reviving a finished task. */
import { describe, expect, it } from "@rstest/core";
import { FileStore } from "../../packages/rein/src/core/store.ts";
import { mention, reads } from "../rein-fakes.ts";
import { KEY, pushed, REPO, rein } from "../rein-harness.ts";

describe("rein: the outbox", () => {
  it("drops what a cancelled task still wanted to write, and the task keeps its stage", async () => {
    const t = rein(reads);
    t.tracker.failComments = true;
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.snapshot().effects.pending).toBe(1);
    await t.engine.cancel(KEY);
    t.tracker.failComments = false;
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.comments()).toEqual([]);
    expect(t.engine.task(KEY)!.stage).toBe("done");
    expect(t.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("does not revive a write that fails while its task is being cancelled", async () => {
    const t = rein(reads);
    t.tracker.writer.comment = async () => {
      await t.engine.cancel(KEY);
      throw new Error("GitHub is down");
    };
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.snapshot().effects.pending).toBe(0);
  });

  it("still posts for a task that is done, and keeps it done when it never gets through", async () => {
    const t = rein(reads);
    t.tracker.down = true;
    await t.engine.intake([pushed(7, t.pull(7))]);
    await t.settle();
    expect(t.engine.task(`${REPO}#7`)!.stage).toBe("done");
    t.tracker.down = false;
    t.clock.t += 600_000;
    await t.settle(1);
    expect(t.tracker.kinds()).toEqual(["review"]);

    t.tracker.down = true;
    await t.engine.enqueue({ repo: REPO, number: 1, body: "what is it?" });
    for (let i = 0; i < 12; i++) {
      await t.settle(1);
      t.clock.t += 600_000;
    }
    expect(t.engine.snapshot().effects.failed).toHaveLength(1);
    expect(t.engine.task(KEY)).toMatchObject({ stage: "done", lastError: "comment: GitHub is down" });
  });

  it("clears reviewedSha when a review permanently fails to post, so the commit can be reviewed again", async () => {
    const t = rein(reads);
    const sha = t.pull(7);
    t.tracker.down = true;
    await t.engine.intake([pushed(7, sha)]);
    for (let i = 0; i < 12; i++) {
      await t.settle(1);
      t.clock.t += 600_000;
    }
    expect(t.engine.task(`${REPO}#7`)).toMatchObject({ stage: "done", lastError: "review: GitHub is down" });
    expect(t.engine.task(`${REPO}#7`)!.reviewedSha).toBeUndefined();
    t.tracker.down = false;
    expect(await t.engine.intake([{ ...pushed(7, sha), id: "pushed:7:retry" }])).toEqual(["stored"]);
  });

  it("does not send an effect that was dropped by a concurrent cancel before perform", async () => {
    const t = rein(reads);
    t.tracker.failComments = true;
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    t.tracker.failComments = false;
    t.clock.t += 600_000;
    // Queue a cancel ahead of the outbox's lock acquisition inside the same tick.
    const origGet = t.store.effects.get.bind(t.store.effects);
    let triggered = false;
    t.store.effects.get = (id) => {
      const found = origGet(id);
      if (!triggered && found?.kind === "comment" && found.doneAt === undefined) {
        triggered = true;
        void t.engine.cancel(KEY);
      }
      return found;
    };
    await t.engine.tick();
    await t.engine.idle();
    expect(t.tracker.comments()).toEqual([]);
    expect(t.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("forgets the error of a write that got through on a retry", async () => {
    const t = rein(reads);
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
    const t = rein(reads);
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
    await t.engine.intake([pushed(7, t.pull(7))]);
    t.tracker.lostReceipts = 1;
    await t.settle();
    t.clock.t += 600_000;
    await t.settle();
    expect(t.tracker.kinds().filter((k) => k === "review")).toHaveLength(1);
    expect(t.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("does the same after a crash between GitHub's answer and the store", async () => {
    const t = rein(reads);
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
    const again = rein(reads, { stateDir: t.stateDir, store: new FileStore(t.path), tracker: t.tracker });
    await again.engine.start();
    await again.settle();
    expect(t.tracker.comments()).toHaveLength(1);
    expect(again.engine.snapshot().effects).toEqual({ pending: 0, failed: [] });
  });

  it("stop() waits for the pass it interrupts", async () => {
    const t = rein(reads);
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
    expect(t.asked).toHaveLength(0); // nothing is dispatched once stopping
    expect(t.engine.snapshot().effects.pending).toBe(0);
  });
});
