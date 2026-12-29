/** No request a person made is lost: not to a crash, an outage or a long queue. */
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import type { Engine } from "../../packages/rein/src/core/engine.ts";
import { FileStore } from "../../packages/rein/src/core/store.ts";
import { hangs, mention, reads } from "../rein-fakes.ts";
import { KEY, opened, pushed, REPO, rein } from "../rein-harness.ts";

describe("rein: requests", () => {
  it("that arrive during an attempt are for the next one", async () => {
    const holder: { late?: ((engine: Engine) => Promise<unknown>) | undefined } = {};
    const t = rein(async (spec) => {
      const { late } = holder;
      holder.late = undefined;
      await late?.(t.engine);
      return reads(spec);
    });
    holder.late = (engine) => engine.intake([mention(REPO, 1, 40, "@mokoton and in German?")]);
    await t.engine.intake([opened]);
    await t.settle();
    expect(t.asked).toHaveLength(2);
    expect(t.asked[0]!.prompt).not.toContain("in German");
    expect(t.asked[1]!.prompt).toContain("in German");
    expect(t.tracker.comments()).toHaveLength(2);

    holder.late = (engine) => engine.intake([mention(REPO, 7, 41, "@mokoton why a loop?")]);
    await t.engine.intake([pushed(7, t.pull(7))]);
    await t.settle();
    expect(t.tracker.kinds().slice(-3)).toEqual(expect.arrayContaining(["review", "react", "comment"]));
    expect(t.asked.at(-1)!.prompt).toMatch(/^ANSWER on pull request #7/);
    expect(t.engine.task(`${REPO}#7`)).toMatchObject({ stage: "done", attempts: 2, failures: 0 });
  });

  for (const resumeOnStart of [true, false]) {
    it(`are given back after a hard crash (resumeOnStart: ${resumeOnStart})`, async () => {
      const reader = hangs();
      const first = rein(reader.script);
      await first.engine.intake([mention(REPO, 1, 11, "@mokoton a very particular question")]);
      await first.engine.tick();
      await reader.started;
      // The host dies here: what is on disk now is all the next one has.
      const stateDir = mkdtempSync(join(tmpdir(), "rein-crash-"));
      copyFileSync(first.path, join(stateDir, "state.json"));
      await first.engine.stop();

      const second = rein(reads, { stateDir, store: new FileStore(join(stateDir, "state.json")), tracker: first.tracker, config: { resumeOnStart } });
      await second.engine.start();
      expect(second.engine.task(KEY)!.pending).toEqual(["comment:11"]);
      if (!resumeOnStart) await second.engine.retry(KEY);
      await second.settle();
      expect(second.asked[0]!.prompt).toContain("a very particular question");
      expect(second.engine.task(KEY)).toMatchObject({ stage: "done", pending: [] });
      expect(second.engine.task(KEY)!.consumed).toBeUndefined();
    });
  }

  it("whose permission check failed are kept, over a restart, and taken once GitHub answers", async () => {
    const first = rein(reads);
    first.tracker.permissionErrors.push(new Error("GitHub 503"));
    expect(await first.engine.intake([mention(REPO, 1, 11)])).toEqual(["deferred"]);
    await first.engine.stop();

    const second = rein(reads, { stateDir: first.stateDir, tracker: first.tracker });
    await second.engine.start();
    first.tracker.permissionErrors.push(new Error("GitHub 503"));
    second.clock.t += 60_000;
    await second.settle(1);
    expect(first.tracker.permissionErrors).toEqual([]);
    expect(second.engine.task(KEY)).toBeUndefined();
    second.clock.t += 10 * 60_000;
    await second.settle();
    expect(second.engine.task(KEY)!.stage).toBe("done");
    expect(await second.engine.intake([mention(REPO, 1, 11)])).toEqual(["duplicate"]);
    expect(second.store.global.get().deferred ?? []).toEqual([]);
  });

  it("of a stranger whose first permission check failed are still refused", async () => {
    const t = rein(reads);
    t.tracker.permissionErrors.push(new Error("GitHub 503"));
    expect(await t.engine.intake([mention(REPO, 1, 11, "@tack do it", "stranger")])).toEqual(["deferred"]);
    t.clock.t += 10 * 60_000;
    await t.settle();
    expect(t.engine.task(KEY)).toBeUndefined();
  });

  it("are all quoted, however many are pending", async () => {
    const t = rein(reads);
    for (let i = 0; i < 45; i++) await t.engine.intake([mention(REPO, 1, 100 + i, `@mokoton question number ${i}.`)]);
    await t.settle();
    for (let i = 0; i < 45; i++) expect(t.asked[0]!.prompt).toContain(`question number ${i}.`);
    // Handled: from now on only the latest are kept.
    await t.engine.intake([mention(REPO, 1, 200)]);
    expect(t.engine.task(KEY)!.notes.length).toBeLessThanOrEqual(30);
  });
});
