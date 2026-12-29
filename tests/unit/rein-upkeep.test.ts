/**
 * What the bot does over months rather than in one task: checkouts go when a
 * task is over, and the store is written only when there is news and does not
 * grow for ever.
 */
import { describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TEARDOWN } from "../../packages/devkit/src/index.ts";
import type { Task } from "../../packages/rein/src/core/model.ts";
import { handle } from "../../packages/rein/src/api/http.ts";
import { SessionBinder } from "../../packages/rein/src/sessions.ts";
import { hangs, mention, reads } from "../rein-fakes.ts";
import { KEY, REPO, rein } from "../rein-harness.ts";

const DAY = 24 * 3600_000;

describe("checkouts", () => {
  it("a blocked task's stays for the next request, and goes when its issue is closed, which polling does not report", async () => {
    const t = rein(() => {
      throw new Error("broke");
    }, { config: { maxAttempts: 1, reconcileMs: 60_000 } });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.task(KEY)!.stage).toBe("blocked");
    expect(existsSync(t.checkout(1))).toBe(true);
    t.tracker.addIssue(REPO, 1, { state: "closed" });
    t.clock.t += 120_000;
    await t.settle(1);
    expect(t.engine.task(KEY)!.stage).toBe("cancelled");
    expect(existsSync(t.checkout(1))).toBe(false);
  });

  it("a task cancelled in the middle of an attempt leaves nothing behind", async () => {
    const reader = hangs();
    const t = rein(reader.script);
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.engine.tick();
    await reader.started;
    await t.engine.cancel(KEY);
    await t.engine.idle();
    expect(t.engine.task(KEY)!.stage).toBe("cancelled");
    expect(t.engine.task(KEY)!.workspace).toBeUndefined();
    expect(existsSync(t.checkout(1))).toBe(false);
  });
});

describe("the store", () => {
  it("writes a poll's cursor when it brought something, and otherwise only now and then", async () => {
    const t = rein(reads, { config: { pollIntervalMs: 1000 } });
    let writes = 0;
    const set = t.store.global.set;
    t.store.global.set = async (value) => {
      writes++;
      await set(value);
    };
    await t.settle(1);
    expect(writes).toBe(1); // the first poll says where the next start begins
    for (let i = 0; i < 20; i++) {
      t.clock.t += 2000;
      await t.settle(1);
    }
    expect(t.tracker.polledWatch).toHaveLength(21);
    expect(writes).toBe(1);
    t.clock.t += 11 * 60_000;
    await t.settle(1);
    expect(writes).toBe(2);
  });

  it("drops tasks that ended long ago, but none with a checkout, an open pull request or anything still to do", async () => {
    const t = rein(reads);
    const old = async (number: number, extra: Partial<Task> = {}) =>
      t.store.tasks.put(`${REPO}#${number}`, { key: `${REPO}#${number}`, repo: REPO, number, isPr: false, title: "", stage: "done", mode: "answer", pending: [], notes: [], attempts: 1, failures: 0, history: [], createdAt: 0, updatedAt: t.clock.t - 100 * DAY, ...extra });
    await old(10);
    await old(11, { updatedAt: t.clock.t - 30 * DAY });
    await old(12, { stage: "blocked" });
    await old(13, { stage: "queued", nextRunAt: t.clock.t + DAY });
    await old(14, { isPr: true });
    await old(15, { isPr: true });
    await old(16);
    t.tracker.addIssue(REPO, 13);
    t.tracker.addIssue(REPO, 14, { isPr: true });
    t.tracker.addIssue(REPO, 15, { isPr: true, state: "closed" });
    await t.store.effects.put("1", { id: "1", uid: "u1", taskKey: `${REPO}#16`, seq: 1, kind: "comment", payload: {}, tries: 1, nextAt: t.clock.t + DAY });
    await t.settle(1);
    expect(t.engine.snapshot().tasks.map((task) => task.number).sort()).toEqual([11, 12, 13, 14, 16]);
  });
});

describe("sessions", () => {
  it("?waiting=1 answers with the sessions that wait for a person, without building the snapshot", async () => {
    const t = rein(() => Promise.reject(new Error("no")), { config: { maxAttempts: 1 } });
    await t.engine.intake([mention(REPO, 1, 11), mention(REPO, 2, 12)]);
    await t.settle();
    expect(t.engine.task(KEY)!.stage).toBe("blocked");
    t.engine.snapshot = () => {
      throw new Error("not for this");
    };
    const response = await handle(t.engine, new Request("http://x/api/rein?waiting=1"), (key) => (key === KEY ? "session-1" : undefined));
    expect(await response.json()).toEqual({ sessions: ["session-1"] });
  });

  it("answers for a task's session from memory, and keeps a sessions file it cannot read", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "rein-sessions-")), "sessions.json");
    const warned: string[] = [];
    const binder = () => new SessionBinder({ path, jobs: () => undefined, exists: async () => true, open: async (task) => `session-of-${task.number}`, cancel: () => {}, warn: (message) => void warned.push(message) });
    const first = binder();
    await first.ensure({ key: "o/r#1", number: 1 } as Task);
    expect(binder().sessionOf("o/r#1")).toBe("session-of-1");
    writeFileSync(path, '{"o/r#1": "sess');
    expect(first.sessionOf("o/r#1")).toBe("session-of-1");
    const later = binder();
    expect(later.sessionOf("o/r#1")).toBeUndefined();
    await later.ensure({ key: "o/r#2", number: 2 } as Task);
    expect(readFileSync(`${path}.bad`, "utf8")).toBe('{"o/r#1": "sess');
    expect(JSON.parse(readFileSync(path, "utf8"))).toEqual({ "o/r#2": "session-of-2" });
    expect(warned).toHaveLength(1);
  });

  it("takes a kill of its job for a cancel, and the host's own stop for none", async () => {
    const cancelled: string[] = [];
    let cancel: ((reason?: string) => void) | undefined;
    const path = join(mkdtempSync(join(tmpdir(), "rein-sessions-")), "sessions.json");
    const jobs = { start: (spec: { run(handle: unknown): { cancel(reason?: string): void } }) => ((cancel = spec.run({ append: () => {}, updateProgress: () => {} }).cancel), "job") };
    const binder = new SessionBinder({ path, jobs: () => jobs as never, exists: async () => true, open: async () => "s", cancel: (key) => void cancelled.push(key), warn: () => {} });
    binder.begin({ key: "o/r#1", repo: "o/r", number: 1 } as Task, { n: 1 } as never);
    await expect.poll(() => cancel).toBeDefined();
    for (const reason of TEARDOWN) cancel!(reason);
    expect(cancelled).toEqual([]);
    cancel!("killed");
    expect(cancelled).toEqual(["o/r#1"]);
  });
});
