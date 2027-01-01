/**
 * A run of Hone. Each round a scout names approaches that differ in kind, a
 * swarm of agents tries them at the same time, each in a worktree of its own, and the
 * locked verifier judges what they commit, one at a time so that timings do not
 * disturb each other. Where several approaches gained, one agent combines them.
 * The best version is where the next round begins. Another agent reviews each commit before it is timed
 * (`general.ts`); the start and the last version are judged at full length.
 *
 * All that agents learn goes to the board, a file they read while they work.
 * Worktrees and branches are made and removed here; agents only commit.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentOrder, FatalRunError, git, isFatalMessage, must } from "@tack/devkit";
import { blindSpot, narrowGains, REVIEW_SCHEMA, reviewPrompt, reviewText, RULES } from "./general.js";
import type { HoneStore } from "./store.js";
import type { Trees } from "./trees.js";
import type { BoardKind, HoneRun, HoneVersion, Review } from "./types.js";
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
  scope: string;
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
  scope: string("for which inputs and devices it gains and why, what the code does for the others, and where you expect a loss"),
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
      `GENERAL: the gain has to hold for every input and device a user may have. Before a commit is timed, another agent looks for work it leaves out and tries to break the reason with inputs of its own. No system may become slower, and the last version is also judged on other systems${settings.oneDevice ? "" : " and a second device"}. The rules:\n${RULES.map((rule) => `- ${rule}`).join("\n")}\nNever change or work around the verifier.`,
      `BOARD: ${boardFile} has what every agent found and what the verifier said. Others add to it while you work: read it before each new experiment, and do not repeat what failed there.`,
      ...(settings.notes ? [`HOW TO BUILD, TEST AND TIME: ${settings.notes}`] : []),
      `RECORDS: ${trees.records}/<name>.patch is the change of each finished candidate.`,
    ].join("\n\n");
  };

  /** An agent that did not write the change tries to break it, in a checkout of its own; a lost connection does not decide. */
  async function review(name: string, from: string, commit: string, scope: string): Promise<Review> {
    const { goal, settings } = run();
    const cwd = await trees.checkout(`${name}-review`, commit);
    const task = {
      label: `review-${name}`,
      cwd,
      prompt: reviewPrompt({ goal, from, commit, scope, notes: settings.notes }),
      schema: REVIEW_SCHEMA,
      signal: AbortSignal.any([signal, AbortSignal.timeout(settings.agentMinutes * 60_000)]),
      order: { cwd, effort: settings.effort },
    };
    try {
      return (await ask(task).catch((error: unknown) => {
        signal.throwIfAborted();
        if (error instanceof FatalRunError) throw error;
        return ask(task);
      })) as Review;
    } finally {
      await trees.close(cwd);
    }
  }

  /** The verifier times: two at once would measure each other. */
  let queue: Promise<unknown> = Promise.resolve();
  /** `from` is the version it may be slower than on no system; the start has none. */
  const judge = (commit: string, { from, ...about }: Pick<HoneVersion, "author" | "title" | "note" | "scope" | "review" | "parents" | "round" | "full"> & { from?: HoneVersion }): Promise<HoneVersion> => {
    const turn = queue.then(async () => {
      signal.throwIfAborted();
      const { verifier, settings } = run();
      const candidate = await trees.checkout("verify", commit);
      try {
        const verdict = await runVerifier({ command: verifier.command, dir: verifier.dir, digest: verifier.digest }, { candidate, commit, full: about.full, signal, timeoutMs: settings.verifierMinutes * 60_000 });
        const narrow = verdict.ok && from ? narrowGains(verdict.systems, from.systems, settings) : [];
        const ok = verdict.ok && narrow.length === 0;
        const why = narrow.join("\n") || refusal(verdict);
        const version = store.submit(id, { ...about, commit, protocol: verifier.version, verdict: { ...verdict, ok }, note: ok ? about.note : `${about.note}\n\nRefused: ${why}`.trim() }).versions.at(-1)!;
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
          const said = await review(name, base.commit, commit, answer.scope);
          if (said.findings.length > 0) {
            wrong = `The reviewer refused ${commit.slice(0, 12)}:\n${said.findings.join("\n")}`;
            post("bottleneck", name, `refused in review: ${said.findings.join("; ")}`);
            continue;
          }
          const version = await judge(commit, { author: name, title: answer.title, note: answer.summary, scope: answer.scope, review: reviewText(said), parents, round, full: false, from: base });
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
      await judge(top.commit, { author: top.author, title: top.title, note: `${top.id} under verifier v${run().verifier.version}`, parents: [top.id], round, full: false });
    }
  }

  /** The long and costly part of the judgement, once: the last version against the start, with the holdout. The next best takes its place if it fails. */
  async function settle(): Promise<void> {
    const start = run().versions.find(({ round }) => round === 0) as HoneVersion & { commit: string };
    const settled = new Set<string>();
    for (let top = best(); top.commit !== start.commit && !settled.has(top.id); top = best()) {
      store.stage(id, `judging ${top.id} at full length`);
      store.invalidate(id, top.id);
      const again = await judge(top.commit, { author: top.author, title: top.title, note: `${top.id} at full length, against the start`, scope: top.scope, review: top.review, parents: [top.id], round: top.round, full: true, from: start });
      settled.add(again.id);
      if (!again.ok) post("dead_end", top.author, `it did not hold at full length: ${again.note.split("Refused: ").at(-1)}`, again.id);
    }
    await trees.keep(best().commit);
  }

  const { settings, base } = run();
  const began = Date.now();
  if (run().versions.length === 0) {
    store.stage(id, "measuring the start");
    const start = await judge(base, { author: "baseline", title: "Start of the run", note: "", parents: [], round: 0, full: true });
    if (!start.ok) throw new FatalRunError(`the version the run starts from does not pass the verifier:\n${start.note}`);
    const blind = blindSpot(start.systems, settings.oneDevice);
    if (blind) throw new FatalRunError(blind);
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
  await settle();
  await git(trees.root, "worktree", "prune");
}
