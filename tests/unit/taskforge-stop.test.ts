/** A person stops a task: its jobs are cancelled, its plan starts nothing more, and taking it up again goes on where it stopped. */
import { describe, expect, it } from "@rstest/core";
import { join } from "node:path";
import { stopOf, stopTask, clearStop } from "../../packages/taskforge/src/shared/stop.js";
import { roundResult, roundsRoot } from "../../packages/taskforge/src/solve/index.js";
import { watchOnce } from "../../packages/taskforge/src/watch.js";
import { headless, plannedTask } from "../taskforge-fixtures.js";

const blind = (task: string, index = 1) => join(roundsRoot(task, 1, "blind"), `round-0${index}`);
const matrix = { mode: "evaluation", models: ["a", "b"], concurrency: 1 };

describe("a stopped task", () => {
  it("cancels what is in flight and starts no further round, until it is taken up again", async () => {
    const t = await plannedTask(matrix, ["1", "1", "1"]);
    try {
      await t.run();
      expect(await stopTask(t.cfg, t.task, "cancelled by its owner")).toMatchObject({ cancelled: 1, errors: [] });
      expect(t.compute.list()).toMatchObject([{ state: "cancelled" }]);
      const notice = await t.settle();
      expect(notice).toContain("stopped");
      expect(notice).toContain("cancelled by its owner");
      expect(t.compute.list()).toHaveLength(1);
      expect(t.report()).toMatchObject({ routing: "stopped" });
      await expect(t.run()).rejects.toThrow(/stopped/);
      clearStop(t.task);
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.report()).toMatchObject({ completed: 2 });
    } finally { t.release(); }
  });

  it("keeps a solver's answer that was already there, and grades it when it is taken up again", async () => {
    const t = await plannedTask(matrix, ["1", "1"]);
    try {
      await t.run();
      await t.compute.poll(); // it has ended; nobody looked yet
      await stopTask(t.cfg, t.task, "the batch was stopped");
      expect(await t.settle()).toContain("stopped");
      expect(t.compute.list()).toHaveLength(1);
      expect(roundResult(blind(t.task))).toMatchObject({ status: "pending_verifier", submission_sha256: expect.any(String) });
      clearStop(t.task);
      await t.run();
      expect(await t.settle()).toContain("evaluation_complete");
      expect(t.compute.list()).toHaveLength(4);
    } finally { t.release(); }
  });

  it("says when a job could not be cancelled, and is stopped all the same", async () => {
    const t = await plannedTask(matrix, ["1", "1"]);
    try {
      await t.run();
      t.molq.cancel = async () => ({ ok: false, error: { message: "unreachable" } });
      expect(await stopTask(t.cfg, t.task, "enough")).toMatchObject({ cancelled: 0, errors: [expect.stringContaining("unreachable")] });
      expect(stopOf(t.task)).toMatchObject({ reason: "enough" });
      await t.compute.poll();
      await watchOnce(t.cfg, () => true, headless);
      expect(t.compute.list()).toHaveLength(1);
    } finally { t.release(); }
  });
});
