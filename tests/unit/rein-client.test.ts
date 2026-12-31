import { expect, it } from "@rstest/core";
import { buildReinModel, stage, steps, stripAnsi } from "../../packages/rein/client/model.ts";
import { reinSnapshot } from "../rein-fakes.ts";

const now = new Date(2026, 11, 29, 12).getTime();
const data = reinSnapshot(now);
const [reviewing, answered, reviewed, blocked, retrying] = data.tasks as [(typeof data.tasks)[number], ...(typeof data.tasks)[number][]];

it("shows how far a task is", () => {
  expect(steps(reviewing, now)).toEqual([
    { title: "New commits", status: "completed", elapsed: "@maintainer · 10m ago" },
    { title: "Review", status: "running", elapsed: expect.stringMatching(/^attempt 1 · 1m/) },
    { title: "Review posted", status: "pending", elapsed: "" },
  ]);
  expect(steps(answered!, now).map((s) => [s.title, s.status])).toEqual([["Request", "completed"], ["Answer", "completed"], ["Answer posted", "completed"]]);
  expect(steps(reviewed!, now).at(-1)).toEqual({ title: "Review posted", status: "completed", elapsed: "on 1111111" });
  expect(steps({ ...reviewed!, lastError: "review: GitHub is down" }, now).map((s) => [s.title, s.status, s.elapsed])).toEqual([
    ["New commits", "completed", "@maintainer · 10m ago"],
    ["Review", "completed", "1 attempt"],
    ["Review posted", "failed", "post failed"],
  ]);
  expect(steps(blocked!, now).map((s) => s.status)).toEqual(["completed", "failed", "pending"]);
  expect(data.tasks.map((t) => stage(t, now))).toEqual(["Reviewing", "done", "done", "blocked", "Waiting · retry"]);
  expect(stripAnsi("\u001b[33mwaiting\u001b[0m")).toBe("waiting");
});

it("puts every open task and today's finished ones on the board, and says what is watched", () => {
  const model = buildReinModel(data, "", now);
  const cells = (row: number) => Object.fromEntries([...model.repoRows[row]!.cells].filter(([, items]) => items.length > 0).map(([column, items]) => [column, items.map((i) => i.raw.ref)]));
  expect(cells(0)).toEqual({ Reviewing: ["#53"], "Done Today": ["#61"] });
  expect(cells(1)).toEqual({ Blocked: ["#121"], Queued: ["#123"] });
  expect(model.counts).toEqual({ all: 5, queued: 1, working: 1, blocked: 1, doneToday: 1 });
  expect(model.repoRows.map((row) => row.subtitle)).toEqual(["Review PRs", "Only when mentioned"]);
  expect(model.metrics.find((m) => m.key === "readers")!.value).toBe("1");
  expect(model.valves).toMatchObject([{ value: "2", subtitle: "1 blocked · 1 to retry" }]);
  expect(buildReinModel(data, "lab/analysis", now).items).toHaveLength(2);
});
