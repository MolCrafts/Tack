/** No request a person made is lost: not to a review, a crash, an outage or a long queue. */
import { copyFileSync, mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import type { Engine } from "../../packages/superagent/src/core/engine.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { commitFile, mention, result, type Script } from "../superagent-fakes.ts";
import { pushed, REPO, superagent, worksAndReviews } from "../superagent-harness.ts";

const opened = { id: "opened:1", source: "poll" as const, kind: "opened" as const, repo: REPO, number: 1, isPr: false, actor: "erin", receivedAt: 0 };

describe("superagent: requests", () => {
  it("works on a request that arrives while it only answers, instead of handing it to the read-only worker", async () => {
    const holder: { engine?: Engine } = {};
    const t = superagent(async ({ cwd, text }) => {
      if (!text.includes("answering a new issue")) {
        commitFile(cwd, "hello.txt", "hello\n");
        return { status: "completed", answer: result("ready", "Added hello.txt") };
      }
      await holder.engine!.intake([mention(REPO, 1, 40, "@tack please add it")]);
      return { status: "completed", answer: result("ready", "Answered", "It is not there yet.") };
    });
    holder.engine = t.engine;
    await t.engine.intake([opened]);
    await t.settle(6);
    expect(t.codex.opened.map((o) => o.access)).toEqual(["read-only", "workspace-write"]);
    expect(t.codex.prompts).toHaveLength(2);
    expect(t.codex.prompts[1]).toContain("@tack please add it");
    expect(t.tracker.comments()[0]).toContain("It is not there yet.");
    expect(t.engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", prNumber: 100 });
  });

  it("does the same during a review", async () => {
    const holder: { late?: () => Promise<unknown> } = {};
    const review = worksAndReviews();
    const t = superagent(async (turn) => {
      if (turn.text.includes("reviewing a pull request")) await holder.late?.();
      return review(turn);
    });
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    const sha = t.openPull(7);
    t.tracker.issues.get(`${REPO}#7`)!.headPushable = true;
    holder.late = async () => {
      delete holder.late;
      await t.engine.intake([mention(REPO, 7, 41, "@tack rename hello")]);
    };
    await t.engine.intake([pushed(7, sha)]);
    await t.settle(6);
    expect(t.tracker.kinds().filter((k) => k === "review")).toHaveLength(1);
    expect(t.codex.prompts.at(-1)).toContain("@tack rename hello");
    expect(t.codex.opened.at(-1)!.access).toBe("workspace-write");
  });

  it("gives a request that arrives in the last turn to the next attempt", async () => {
    const holder: { engine?: Engine } = {};
    let turns = 0;
    const t = superagent(async ({ cwd }) => {
      turns += 1;
      if (turns === 1) await holder.engine!.intake([mention(REPO, 1, 12, "@tack also bye")]);
      commitFile(cwd, `f${turns}.txt`, "x\n");
      return { status: "completed", answer: result("ready", `turn ${turns}`) };
    }, { config: { maxTurns: 1 } });
    holder.engine = t.engine;
    await t.engine.intake([mention(REPO, 1, 11)]);
    await t.settle();
    expect(t.engine.task(`${REPO}#1`)).toMatchObject({ failures: 0, attempts: 2 });
    expect(t.codex.prompts[1]).toContain("@tack also bye");
  });

  for (const resumeOnStart of [true, false]) {
    it(`gives a worker's request back after a hard crash (resumeOnStart: ${resumeOnStart})`, async () => {
      let begin!: () => void;
      const started = new Promise<void>((resolve) => (begin = resolve));
      const hangs: Script = ({ spec }) => {
        begin();
        return new Promise((resolve) => spec.signal.addEventListener("abort", () => resolve({ status: "interrupted" })));
      };
      const first = superagent(hangs);
      await first.engine.intake([mention(REPO, 1, 11, "@tack a very particular wish")]);
      await first.engine.tick();
      await started;
      // The host dies here: what is on disk now is all the next one has.
      const stateDir = mkdtempSync(join(tmpdir(), "superagent-crash-"));
      copyFileSync(first.path, join(stateDir, "state.json"));
      await first.engine.stop();

      const second = superagent(worksAndReviews(), { stateDir, store: new FileStore(join(stateDir, "state.json")), tracker: first.tracker, config: { resumeOnStart } });
      await second.engine.start();
      expect(second.engine.task(`${REPO}#1`)!.pending).toEqual(["comment:11"]);
      if (!resumeOnStart) await second.engine.retry(`${REPO}#1`);
      await second.settle();
      expect(second.codex.prompts[0]).toContain("a very particular wish");
      expect(second.engine.task(`${REPO}#1`)).toMatchObject({ stage: "waiting", pending: [] });
      expect(second.engine.task(`${REPO}#1`)!.consumed).toBeUndefined();
    });
  }

  it("keeps a request whose permission check failed, over a restart, and takes it once GitHub answers", async () => {
    const first = superagent(worksAndReviews());
    first.tracker.permissionErrors.push(new Error("GitHub 503"));
    expect(await first.engine.intake([mention(REPO, 1, 11)])).toEqual(["deferred"]);
    await first.engine.stop();

    const second = superagent(worksAndReviews(), { stateDir: first.stateDir, tracker: first.tracker });
    await second.engine.start();
    first.tracker.permissionErrors.push(new Error("GitHub 503"));
    second.clock.t += 60_000;
    await second.settle(1);
    expect(first.tracker.permissionErrors).toEqual([]);
    expect(second.engine.task(`${REPO}#1`)).toBeUndefined();
    second.clock.t += 10 * 60_000;
    await second.settle();
    expect(second.engine.task(`${REPO}#1`)!.stage).toBe("waiting");
    expect(await second.engine.intake([mention(REPO, 1, 11)])).toEqual(["duplicate"]);
    expect(second.store.global.get().deferred ?? []).toEqual([]);
  });

  it("still refuses a stranger whose first permission check failed", async () => {
    const t = superagent(worksAndReviews());
    t.tracker.permissionErrors.push(new Error("GitHub 503"));
    expect(await t.engine.intake([mention(REPO, 1, 11, "@tack do it", "stranger")])).toEqual(["deferred"]);
    t.clock.t += 10 * 60_000;
    await t.settle();
    expect(t.engine.task(`${REPO}#1`)).toBeUndefined();
  });

  it("quotes every pending request, however many arrived", async () => {
    const t = superagent(worksAndReviews());
    for (let i = 0; i < 45; i++) await t.engine.intake([mention(REPO, 1, 100 + i, `@tack wish number ${i}.`)]);
    await t.settle();
    for (let i = 0; i < 45; i++) expect(t.codex.prompts[0]).toContain(`wish number ${i}.`);
    // Handled: from now on only the latest are kept.
    await t.engine.intake([mention(REPO, 1, 200)]);
    expect(t.engine.task(`${REPO}#1`)!.notes.length).toBeLessThanOrEqual(30);
  });
});
