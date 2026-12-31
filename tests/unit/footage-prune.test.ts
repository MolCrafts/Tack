/** What the footage record drops: old calls, and only the sessions and agents nothing left refers to. */
import { DatabaseSync } from "node:sqlite";
import { expect, it } from "@rstest/core";
import { Footage } from "../../packages/footage/src/store.ts";

const DAY = 24 * 3600_000;
const T = Date.UTC(2026, 11, 25, 12);

it("a session, run and agent older than a week stay while newer calls belong to them, and go after the last", () => {
  let now = T - 8 * DAY;
  const footage = new Footage(new DatabaseSync(":memory:"), { bytes: 50 * 2 ** 20, days: 7 }, () => now);
  const call = (id: string, agent: string, at: number) => footage.recordAll([{ id, kind: "tool", name: "bash", agent, at }, { id, kind: "tool", agent, outcome: "ok", at: at + 5 }]);
  footage.recordAll([
    { id: "run", kind: "run", name: "r", session: "s", at: now },
    { id: "worker", kind: "agent", name: "w", run: "run", parent: "s", session: "s", at: now },
    { id: "gone", kind: "agent", name: "g", session: "other", at: now, outcome: "ok" },
  ]);
  call("old", "worker", now);
  now = T;
  call("new", "worker", now);
  footage.prune();
  const keys = () => footage.all("SELECT * FROM calls ORDER BY id").map((row) => row.key ?? row.name);
  expect(keys().sort()).toEqual(["bash", "run", "s", "worker"]);
  const row = footage.all("SELECT * FROM calls WHERE kind = 'tool'")[0]!;
  expect([footage.get(row.agent!)?.key, footage.get(row.session!)?.key]).toEqual(["worker", "s"]);
  now = T + 8 * DAY;
  footage.prune();
  expect(keys()).toEqual([]);
  footage.close();
});

it("a file too big loses calls, not the session they belong to", () => {
  const footage = new Footage(new DatabaseSync(":memory:"), { bytes: 200_000, days: 1e6 }, () => T);
  footage.recordAll([{ id: "s", kind: "agent", name: "main", at: T - DAY }]);
  footage.recordAll(Array.from({ length: 6000 }, (_, n) => ({ id: `c${n}`, kind: "tool" as const, name: "a tool with a long name", agent: "s", at: T - DAY + n, outcome: "ok" as const })));
  footage.prune();
  const [{ count }] = footage.db.prepare("SELECT count(*) AS count FROM calls").all() as [{ count: number }];
  expect(count).toBeGreaterThan(100);
  expect(count).toBeLessThan(6000);
  expect(footage.find("s")?.kind).toBe("agent");
  footage.close();
});
