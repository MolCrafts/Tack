/**
 * A run of Hone. Each round a scout names approaches that differ in kind, a
 * swarm of agents tries them at the same time, each in a worktree of its own, and the
 * locked verifier judges what they commit, one at a time so that timings do not
 * disturb each other. Where several approaches gained, one agent combines them.
 * The best version is where the next round begins.
 *
 * All that agents learn goes to the board, a file they read while they work.
 * Worktrees and branches are made and removed here; agents only commit.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentOrder, FatalRunError, git, isFatalMessage, must } from "@tack/devkit";
import type { HoneStore } from "./store.js";
import type { Trees } from "./trees.js";
import type { BoardKind, HoneRun, HoneVersion } from "./types.js";
import { runVerifier, type VerifierVerdict } from "./verifier.js";

export interface AgentTask {
  label: string;
  cwd: string;
  prompt: string;
  schema: Record<string, unknown>;
  signal: AbortSignal;
  order: AgentOrder;
}

export interface LoopDeps {
  store: HoneStore;
  id: string;
  trees: Trees;
  /** Ask one agent; its answer follows `schema`. */
  ask(task: AgentTask): Promise<unknown>;
  signal: AbortSignal;
  /** Whether the run is to end after this round. */
  ending(): boolean;
  pauseMs?: number;
}

interface Approach {
  slug: string;
  title: string;
  idea: string;
  expected: string;
}
interface Answer {
  status: "ready" | "dead_end";
  title: string;
  summary: string;
  finding: string;
}

const string = (description: string) => ({ type: "string", description });
const object = (properties: Record<string, unknown>) => ({ type: "object", additionalProperties: false, required: Object.keys(properties), properties });

export const scoutSchema = (most: number) =>
  object({
    bottleneck: string("where the time goes now, with the numbers that show it"),
    approaches: {
      type: "array",
      minItems: 1,
      maxItems: most,
      items: object({
        slug: string("short name: lower-case letters, digits and hyphens"),
        title: string("the approach in one line"),
        idea: string("what to change, where, and why it is faster; the published method where there is one"),
        expected: string("the gain you expect and how you estimated it"),
      }),
    },
  });

export const WORK_SCHEMA = object({
  status: { type: "string", enum: ["ready", "dead_end"], description: "ready: committed and worth the verifier's time; dead_end: this approach does not pay" },
  title: string("what the commit does, in one line"),
  summary: string("what changed and what you measured, with numbers"),
  finding: string("what the other agents should know, a failure included: one or two sentences with numbers"),
});

const percent = (ratio: number): string => `${ratio >= 1 ? "+" : ""}${((ratio - 1) * 100).toFixed(1)}%`;

/** Why the verifier refused it, for the agent that has to repair it. */
export function refusal({ checks, note }: Pick<VerifierVerdict, "checks" | "note">): string {
  const failed = checks.filter(({ ok }) => !ok).map(({ name, marginPct, detail }) => `${name}: ${detail ?? ""} (${Math.round(marginPct)}% of its limit)`);
  return [...failed, ...(note ? [note] : [])].join("\n") || "it gave no reason";
}

export function boardText({ target, board, versions }: Pick<HoneRun, "target" | "board" | "versions">): string {
  const lines = versions.map(({ id, title, score, ok, invalidatedBy, commit, marginPct }) => `- ${id} ${ok && invalidatedBy === undefined ? `${score.toFixed(3)}x, ${marginPct}% of the tightest limit` : "REFUSED"}: ${title}${commit ? ` (${commit.slice(0, 12)})` : ""}`);
  const posts = board.map(({ kind, agent, text, version }) => `- [${kind}] ${agent}${version ? ` ${version}` : ""}: ${text}`);
  return `# ${target}\n\n## Versions the verifier judged\n\n${lines.join("\n") || "none"}\n\n## What agents found, newest first\n\n${posts.join("\n") || "nothing yet"}\n`;
}

export async function honeLoop({ store, id, trees, ask, signal: stop, ending, pauseMs = 2_000 }: LoopDeps): Promise<void> {
  // One fault that no agent can mend ends the others too.
  const broken = new AbortController();
  const signal = AbortSignal.any([stop, broken.signal]);
  const run = (): HoneRun => store.get(id)!;
  const boardFile = join(trees.records, "board.md");
  const showBoard = () => writeFileSync(boardFile, boardText(run()));
  const post = (kind: BoardKind, agent: string, text: string, version?: string) => {
    store.post(id, { kind, agent, text, version });
    showBoard();
  };
  const best = (): HoneVersion & { commit: string } => {
    const { bestVersionId, versions } = run();
    const found = versions.find((version) => version.id === bestVersionId);
    if (found?.commit === undefined) throw new FatalRunError("no version of this run passes its verifier");
    return found as HoneVersion & { commit: string };
  };

  const common = (): string => {
    const { target, goal, verifier, settings } = run();
    return [
      `TARGET: ${target}. GOAL: ${goal}`,
      "The repository's AGENTS.md comes first.",
      `JUDGE: a locked verifier decides, not you. It builds the committed version, times it against ${verifier.oracle} on ${verifier.device} and checks:\n${verifier.invariants.map(({ name, limit }) => `- ${name}: ${limit}`).join("\n")}`,
      "HONEST: the gain has to hold for every input a user may have. Never special-case the test systems or their settings, never loosen a cutoff, tolerance or precision to gain time, and never read, change or work around the verifier.",
      `BOARD: ${boardFile} has what every agent found and what the verifier said. Others add to it while you work: read it before each new experiment, and do not repeat what failed there.`,
      ...(settings.notes ? [`HOW TO BUILD, TEST AND TIME: ${settings.notes}`] : []),
      `RECORDS: ${trees.records}/<name>.patch is the change of each finished candidate.`,
    ].join("\n\n");
  };

  /** The verifier times: two at once would measure each other. */
  let queue: Promise<unknown> = Promise.resolve();
  const judge = (commit: string, about: { author: string; title: string; note: string; parents: string[]; round: number }): Promise<HoneVersion> => {
    const turn = queue.then(async () => {
      signal.throwIfAborted();
      const { verifier } = run();
      const candidate = await trees.checkout("verify", commit);
      try {
        const verdict = await runVerifier({ command: verifier.command, dir: verifier.dir, digest: verifier.digest }, { candidate, commit, signal, timeoutMs: run().settings.verifierMinutes * 60_000 });
        const version = store.submit(id, { ...about, commit, protocol: verifier.version, verdict, note: verdict.ok ? about.note : `${about.note}\n\nRefused: ${refusal(verdict)}`.trim() }).versions.at(-1)!;
        if (version.ok) await trees.hold(version.id, commit);
        showBoard();
        return version;
      } finally {
        await trees.close(candidate);
      }
    });
    queue = turn.catch(() => undefined);
    return turn;
  };

  /** One agent in a worktree of its own, until the verifier takes its version, it gives up, or its repairs are used up. */
  async function work(name: string, task: string, title: string, base: HoneVersion & { commit: string }, parents: string[], round: number): Promise<HoneVersion | undefined> {
    const { settings } = run();
    const path = await trees.open(name, base.commit);
    store.active(id, 1);
    try {
      let conversation: string | undefined;
      let wrong: string | undefined;
      for (let attempt = 0; attempt <= settings.repairs; attempt += 1) {
        const say = wrong && `${wrong}\n\nRepair it in the same worktree, commit, and answer in the same form. If the approach cannot be made right, answer dead_end.`;
        const answer = (await ask({
          label: `${name}${attempt > 0 ? `-${attempt + 1}` : ""}`,
          cwd: path,
          prompt: `${common()}\n\n${task}${say ? `\n\nYou tried it before. ${say}` : ""}`,
          schema: WORK_SCHEMA,
          signal: AbortSignal.any([signal, AbortSignal.timeout(settings.agentMinutes * 60_000)]),
          order: {
            cwd: path,
            effort: settings.effort,
            started: (its) => (conversation = its),
            ...(say && conversation !== undefined && { resume: { conversation, say } }),
          },
        })) as Answer;
        if (answer.status === "dead_end") {
          post("dead_end", name, answer.finding);
          return undefined;
        }
        const commit = await trees.head("HEAD", path);
        if ((await must(path, "status", "--porcelain")) !== "") wrong = "Your worktree has uncommitted changes: only a commit is judged.";
        else if (commit === base.commit) wrong = "You committed nothing.";
        else {
          const version = await judge(commit, { author: name, title: answer.title, note: answer.summary, parents, round });
          if (version.ok) {
            post(version.score > base.score ? "breakthrough" : "dead_end", name, `${percent(version.score / base.score)} against ${base.id}. ${answer.finding}`, version.id);
            return version;
          }
          wrong = `The verifier refused ${commit.slice(0, 12)}:\n${version.note}`;
          post("bottleneck", name, `refused: ${version.note.split("Refused: ").at(-1)}`, version.id);
        }
      }
      post("dead_end", name, `given up after ${settings.repairs} repairs: ${title}`);
      return undefined;
    } catch (error) {
      signal.throwIfAborted();
      const why = error instanceof Error ? error.message : String(error);
      if (error instanceof FatalRunError || isFatalMessage(why)) {
        broken.abort(error);
        throw error;
      }
      post("bottleneck", name, `its agent ended without a result (${why}): ${title}`);
      return undefined;
    } finally {
      store.active(id, -1);
      await trees.record(path, name, base.commit);
      await trees.close(path);
    }
  }

  /** A stricter verifier judges the best version again before anything is built on it. */
  async function rejudge(round: number): Promise<void> {
    for (let top = best(); top.protocol !== run().verifier.version; top = best()) {
      store.invalidate(id, top.id);
      await judge(top.commit, { author: top.author, title: top.title, note: `${top.id} under verifier v${run().verifier.version}`, parents: [top.id], round });
    }
  }

  const { settings, base } = run();
  const began = Date.now();
  if (run().versions.length === 0) {
    store.stage(id, "measuring the start");
    const start = await judge(base, { author: "baseline", title: "Start of the run", note: "", parents: [], round: 0 });
    if (!start.ok) throw new FatalRunError(`the version the run starts from does not pass the verifier:\n${start.note}`);
  }
  await trees.keep(best().commit);

  let idle = 0;
  for (let round = run().round + 1; round <= settings.rounds && idle < settings.patience; round += 1) {
    while (run().status === "paused") await sleep(pauseMs, undefined, { signal });
    signal.throwIfAborted();
    if (ending() || Date.now() - began > settings.hours * 3_600_000) break;
    await rejudge(round);
    const from = best();
    showBoard();

    store.stage(id, `round ${round}: looking for approaches`, round);
    const size = run().agents.max;
    const look = await trees.checkout("scout", from.commit);
    let approaches: Approach[];
    try {
      const plan = (await ask({
        label: `scout-r${round}`,
        cwd: look,
        prompt:
          `${common()}\n\nYOU SCOUT for a swarm of ${size} agents. The best version, ${from.id} at ${from.score.toFixed(3)}x, is checked out here. Find where its time goes, from profiles and measurements where you can make them, and name ${size} approaches, one for each agent. ` +
          "They are tried at the same time and independently, so let them differ in kind: another algorithm, another split of the work, another data layout, another way to run on the device; not one idea with different constants. Include at least one that is bold. Leave out what the board shows to fail, unless you say what is different now. Change no file here.",
        schema: scoutSchema(size),
        signal,
        order: { cwd: look, effort: settings.effort, readOnly: true },
      })) as { bottleneck: string; approaches: Approach[] };
      post("bottleneck", `scout-r${round}`, plan.bottleneck);
      approaches = plan.approaches;
    } finally {
      await trees.close(look);
    }

    store.stage(id, `round ${round}: ${approaches.length} agents at work`);
    const all = approaches.map(({ title }) => title);
    const tried = await Promise.allSettled(
      approaches.map(({ slug, title, idea, expected }, index) => {
        const name = `r${round}-${index + 1}-${slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "approach"}`;
        const others = all.filter((_, other) => other !== index);
        const task =
          `YOU TRY ONE APPROACH, in this worktree, which begins at ${from.id}: ${title}\n${idea}\nExpected: ${expected}\n\n` +
          `Others try these at the same time; leave them alone: ${others.join("; ") || "none"}.\n\n` +
          "Measure the start first, then change, measure and test until it pays or is shown not to. Keep only what pays. Commit in this worktree on the branch that is checked out; make no other worktree or branch, and push nothing.";
        return work(name, task, title, from, [from.id], round);
      }),
    );
    const failed = tried.find((one) => one.status === "rejected");
    if (failed !== undefined) throw failed.reason;

    const gains = tried
      .flatMap((one) => (one.status === "fulfilled" && one.value !== undefined && one.value.score > from.score ? [one.value] : []))
      .sort((a, b) => b.score - a.score);
    if (gains.length > 1) {
      store.stage(id, `round ${round}: combining ${gains.length} versions`);
      const [top, ...rest] = gains as [HoneVersion, ...HoneVersion[]];
      const task =
        `YOU COMBINE what this round gained. The worktree begins at ${top.id} (${top.title}). Bring in, best first, and keep each only if it still pays:\n` +
        `${rest.map(({ id: its, title, score, commit }) => `- ${its}, ${score.toFixed(3)}x, git diff ${from.commit} ${commit}: ${title}`).join("\n")}\n\n` +
        "Where two do the same work in different ways, keep one; leave no dead path behind. Commit in this worktree on the branch that is checked out, and push nothing.";
      await work(`r${round}-combined`, task, `Combine ${gains.map((one) => one.id).join(", ")}`, top as HoneVersion & { commit: string }, gains.map((one) => one.id), round);
    }

    const now = best();
    await trees.keep(now.commit);
    idle = now.score >= from.score * (1 + settings.minGain) ? 0 : idle + 1;
  }
  await git(trees.root, "worktree", "prune");
}
