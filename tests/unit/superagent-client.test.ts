import { expect, it } from "@rstest/core";
import { steps } from "../../packages/superagent/client/model.ts";
import { stage, stripAnsi } from "../../scripts/plugin-viewers/superagent-task.ts";
import { superagentSnapshot } from "../superagent-fakes.ts";
const now = Date.now();
const { tasks } = superagentSnapshot(now);
it("tracks a CI fix through checks and review", () => {
  const task = tasks[0]!;
  expect(steps(task, now).map((s) => [s.title, s.status])).toEqual([
    ["CI failed", "completed"],
    ["Fix", "completed"],
    ["Pull request", "completed"],
    ["Checks", "running"],
    ["Merge", "pending"],
  ]);
  expect(steps(task, now)[0]?.elapsed).toBe("main · a6e9812");
  expect(steps({ ...task, waitingOn: "review", ci: { sha: task.pushedSha!, state: "success" } }, now).map((s) => s.status)).toEqual([
    "completed",
    "completed",
    "completed",
    "completed",
    "running",
  ]);
});
it("distinguishes work, human decisions and blocked requests", () => {
  expect(tasks.slice(0, 3).map((t) => stage(t, now))).toEqual(["Waiting · CI", "Reviewing", "Waiting · you"]);
  expect(
    steps(
      tasks.find((t) => t.stage === "blocked")!,
      now,
    )[1]?.status,
  ).toBe("failed");
  expect(stripAnsi("\u001b[33mwaiting\u001b[0m")).toBe("waiting");
});
it("shows posted reviews and replies only after successful work", () => {
  const task = tasks[3]!;
  expect(steps({ ...task, origin: "review", reviewedSha: "111111122222" }, now).at(-1)).toEqual({
    title: "Review posted",
    status: "completed",
    elapsed: "on 1111111",
  });
  expect(steps(task, now).at(-1)?.title).toBe("Reply posted");
  expect(steps({ ...task, stage: "blocked", history: [] }, now).map((s) => s.status)).toEqual([
    "completed",
    "failed",
    "pending",
  ]);
});
