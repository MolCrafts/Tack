/**
 * A run of Hone. Each round a scout names what to do: one approach if that is clear, several if only
 * trying shows which is right. Agents try them at the same time, each in a worktree of its own, and each
 * runs the locked verifier on its commit once. Another agent reads the change if it gained (`general.ts`).
 * The best version is where the next round begins.
 *
 * All that agents learn goes to the board, a file they read while they work.
 * Worktrees and branches are made and removed here; agents only commit.
 */
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { type AgentEvent, type AgentOrder, FatalRunError, git, isFatalMessage, must } from "@tack/devkit";
import { better, ratios, REVIEW_SCHEMA, reviewPrompt, reviewText, RULES, slower, speeds } from "./general.js";
import { addLog } from "./log.js";
import { losses, type Profile, profile, profileText } from "./profile.js";
import type { HoneStore } from "./store.js";
import type { Trees } from "./trees.js";
import type { BoardKind, HoneRun, HoneVersion, Review } from "./types.js";
import { judged, judgeScript, runVerifier, type VerifierVerdict } from "./verifier.js";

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
      description: `one if it is clear what to do; more, up to ${most}, only if you cannot tell which of them is right`,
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
  summary: string("what changed and what you measured, with the numbers of each system and no mean over them; say what a version does, not its number"),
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
  const lines = versions.map(({ id, title, systems, ok, invalidatedBy, commit, marginPct }) => `- ${id} ${ok && invalidatedBy === undefined ? `${speeds(systems)}; ${marginPct}% of the tightest limit` : "REFUSED"}: ${title}${commit ? ` (${commit.slice(0, 12)})` : ""}`);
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
  const log = (agent: string, text: string) => addLog(trees.records, agent, text);
  /** What an agent says while it works; its answer, which is JSON, is told once it was judged. */
  const hear = (agent: string) => ({ type, text }: AgentEvent): void => {
    if (type === "message" && text && !text.startsWith("{")) log(agent, text);
  };
  const post = (kind: BoardKind, agent: string, text: string, version?: string, said = text) => {
    store.post(id, { kind, agent, text, version });
    log(agent, said);
    showBoard();
  };
  const best = (): HoneVersion & { commit: string } => {
    const { bestVersionId, versions } = run();
    const found = versions.find((version) => version.id === bestVersionId);
    if (found?.commit === undefined) throw new FatalRunError("no version of this run passes its verifier");
    return found as HoneVersion & { commit: string };
  };

  const mind = (): Pick<AgentOrder, "model" | "effort"> => {
    const { model, effort } = run().settings;
    return { ...(model && { model }), ...(effort && { effort }) };
  };

  const common = (): string => {
    const { target, goal, verifier, settings } = run();
    return [
      `TARGET: ${target}. GOAL: ${goal}`,
      "The repository's AGENTS.md comes first.",
      `JUDGE: \`sh ${judgeScript(trees.records, verifier)}\` in your worktree builds your commit, times it against ${verifier.oracle} on ${verifier.device} and checks it. Its result counts and nobody runs it again: run it once, when your commit is final, and see it end before you answer. Until then time only what you change, on one small input. It checks:\n${verifier.invariants.map(({ name, limit }) => `- ${name}: ${limit}`).join("\n")}`,
      `GENERAL: the gain has to hold for every input and device a user may have; another agent reads a change that gained and looks for work it leaves out without a check. No system may become slower. The rules:\n${RULES.map((rule) => `- ${rule}`).join("\n")}\nNever change or work around the verifier.`,
      `BOARD: ${boardFile} has what every agent found and what the verifier said. Others add to it while you work: read it before each new experiment, and do not repeat what failed there.`,
      "SAY in one or two plain sentences what you do next and what you found, at the start and then at each step that matters: people follow the work by that.",
      "Where you rely on how the device, its compiler or a library behaves, read its documentation instead of trusting your memory.",
      ...(settings.notes ? [`HOW TO BUILD, TEST AND TIME: ${settings.notes}`] : []),
      `RECORDS: ${trees.records}/<name>.patch is the change of each finished candidate.`,
    ].join("\n\n");
  };

  /** An agent that did not write the change reads it, in a checkout of its own; a lost connection does not decide. */
  async function review(name: string, from: string, commit: string, scope: string): Promise<Review> {
    const { goal, settings } = run();
    const cwd = await trees.checkout(`${name}-review`, commit);
    const task = {
      label: `review-${name}`,
      cwd,
      prompt: reviewPrompt({ goal, from, commit, scope }),
      schema: REVIEW_SCHEMA,
      signal: AbortSignal.any([signal, AbortSignal.timeout(settings.agentMinutes * 60_000)]),
      order: { cwd, ...mind(), heard: hear(`review-${name}`) },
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

  type About = Pick<HoneVersion, "author" | "title" | "note" | "scope" | "review" | "parents" | "round"> & { from?: HoneVersion };

  /** `from` is the version it may be slower than on no system; the start has none. */
  async function submit(commit: string, verdict: VerifierVerdict, { from, ...about }: About): Promise<HoneVersion> {
    const lost = verdict.ok && from ? slower(verdict.systems, from.systems) : [];
    const ok = verdict.ok && lost.length === 0;
    const why = lost.join("\n") || refusal(verdict);
    const version = store.submit(id, { ...about, commit, protocol: run().verifier.version, verdict: { ...verdict, ok }, note: ok ? about.note : `${about.note}\n\nRefused: ${why}`.trim() }).versions.at(-1)!;
    if (version.ok) await trees.hold(version.id, commit);
    showBoard();
    return version;
  }

  /** Judges a version that no agent of this run has judged: the start, and the best one under a new verifier. */
  async function judge(commit: string, about: About): Promise<HoneVersion> {
    const { verifier, settings } = run();
    const candidate = await trees.checkout("verify", commit);
    try {
      return await submit(commit, await runVerifier(verifier, { candidate, commit, signal, timeoutMs: settings.verifierMinutes * 60_000 }), about);
    } finally {
      await trees.close(candidate);
    }
  }

  /** One agent in a worktree of its own, until the verifier takes its version, it gives up, or its repairs are used up. */
  async function work(name: string, task: string, title: string, base: HoneVersion & { commit: string }, parents: string[], round: number): Promise<HoneVersion | undefined> {
    const { settings } = run();
    const path = await trees.open(name, base.commit);
    store.active(id, 1);
    log(name, title);
    // What the reviewer refused last. It was judged, so it is a version too, unless a repair takes its place.
    let refused: (() => Promise<unknown>) | undefined;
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
            ...mind(),
            heard: hear(name),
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
          const verdict = judged(trees.records, commit, run().verifier);
          if (verdict === undefined) {
            wrong = `Nobody judged ${commit.slice(0, 12)}: run sh ${join(trees.records, "judge.sh")} in your worktree and wait for its end.`;
            continue;
          }
          const about = { author: name, title: answer.title, note: answer.summary, scope: answer.scope, parents, round, from: base };
          const gained = verdict.ok && better(verdict.systems, base.systems);
          const said = gained ? await review(name, base.commit, commit, answer.scope) : undefined;
          if (said && said.findings.length > 0) {
            wrong = `The reviewer refused ${commit.slice(0, 12)}:\n${said.findings.join("\n")}`;
            post("bottleneck", name, `refused in review: ${said.findings.join("; ")}`);
            refused = () => submit(commit, { ...verdict, ok: false, note: said.findings.join("\n") }, { ...about, review: reviewText(said) });
            continue;
          }
          refused = undefined;
          const version = await submit(commit, verdict, { ...about, review: said && reviewText(said) });
          if (version.ok) {
            const gains = ratios(version.systems, base.systems).map((its) => `${its.name} ${percent(its.change)}`);
            post(gained ? "breakthrough" : "dead_end", name, `${gains.join(", ")} against ${base.id}. ${answer.finding}`, version.id, gains.join(", "));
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
      if (!signal.aborted) await refused?.();
      await trees.record(path, name, base.commit);
      await trees.close(path);
    }
  }

  /** Where the time goes, here and in the reference. A profile that fails costs the round its target, not the run. */
  async function measure(candidate: string, { commit, id: version }: HoneVersion & { commit: string }): Promise<Profile | undefined> {
    const { settings, cwd, verifier } = run();
    if (!settings.profile) return undefined;
    store.stage(id, `profiling against ${verifier.oracle}`);
    try {
      const found = await profile(settings.profile, { cwd, candidate, commit, records: trees.records, signal, timeoutMs: settings.verifierMinutes * 60_000 });
      const most = losses(found).slice(0, 3).map(({ name, loss }) => `${name} ${(loss * 100).toFixed(0)}%`);
      post("bottleneck", "profile", `${version} against ${verifier.oracle}:\n${profileText(found, verifier.oracle)}`, version, `Of our step, lost against ${verifier.oracle}: ${most.join(", ")}`);
      return found;
    } catch (error) {
      signal.throwIfAborted();
      log("profile", error instanceof Error ? error.message : String(error));
      return undefined;
    }
  }

  /** What the scout is to work on: the largest loss. */
  const target = (where: Profile): string => {
    const { oracle } = run().verifier;
    return (
      `Its time was measured stage by stage against ${oracle} on the same device and inputs; do not measure that again:\n\n${profileText(where, oracle)}\n\n` +
      `Work on the stage at the top, where most is lost. First find out why ${oracle} needs less there: how much work each of the two does (pairs, tiles, blocks, passes, bytes, rebuilds), and how fast each does it; read the source of ${oracle} or its published method, and measure what is missing. Take the method from it, never its code. Then name the change that closes that gap, in the structure of the stage if that is where it comes from, not a small saving beside it. ` +
      "Take a lower stage only if you show with numbers that the one above cannot be made faster now. Say how much of the loss in the table the change wins back, and from which counts or times that follows. "
    );
  };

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

    store.stage(id, `round ${round}: looking for approaches`);
    const size = run().agents.max;
    const look = await trees.checkout("scout", from.commit);
    let approaches: Approach[];
    try {
      const where = await measure(look, from);
      const plan = (await ask({
        label: `scout-r${round}`,
        cwd: look,
        prompt:
          `${common()}\n\nYOU SCOUT. The best version, ${from.id} (${speeds(from.systems)}), is checked out here. ` +
          (where ? target(where) : "Find where its time goes, from profiles and measurements where you can make them, and say what to do about it. ") +
          `Name ONE approach if the bottleneck and the change it needs are clear; one approach may hold several changes that you are sure of. Name more, up to ${size}, only if you really cannot tell which way is right and only trying them shows it: each gets an agent of its own, they start at the same time, and the best one goes on. Then let them be different answers to the same question, not one idea with different constants, and say in each what makes it uncertain. ` +
          "A gain of an earlier round that is on the board but not in this version may be brought in as an approach; its patch is in the records. Leave out what the board shows to fail, unless you say what is different now. Commit nothing: this checkout is thrown away.",
        schema: scoutSchema(size),
        signal,
        order: { cwd: look, ...mind(), heard: hear(`scout-r${round}`) },
      })) as { bottleneck: string; approaches: Approach[] };
      post("bottleneck", `scout-r${round}`, plan.bottleneck);
      approaches = plan.approaches.slice(0, size);
      if (approaches.length === 0) throw new Error(`the scout of round ${round} named no approach`);
    } finally {
      await trees.close(look);
    }

    store.stage(id, `round ${round}: ${approaches.length} ${approaches.length === 1 ? "agent" : "agents"} at work`, round);
    const all = approaches.map(({ title }) => title);
    const tried = await Promise.allSettled(
      approaches.map(({ slug, title, idea, expected }, index) => {
        const name = `r${round}-${index + 1}-${slug.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 40) || "approach"}`;
        const others = all.filter((_, other) => other !== index);
        const task =
          `YOU TRY ONE APPROACH, in this worktree, which begins at ${from.id}: ${title}\n${idea}\nExpected: ${expected}\n\n` +
          (others.length > 0 ? `Others try these at the same time; leave them alone: ${others.join("; ")}.\n\n` : "") +
          "Measure the start first, then change, measure and test until it pays or is shown not to. Keep only what pays. Commit in this worktree on the branch that is checked out; make no other worktree or branch, and push nothing.";
        return work(name, task, title, from, [from.id], round);
      }),
    );
    const failed = tried.find((one) => one.status === "rejected");
    if (failed !== undefined) throw failed.reason;

    const now = best();
    await trees.keep(now.commit);
    idle = ratios(now.systems, from.systems).some(({ change }) => change >= 1 + settings.minGain) ? 0 : idle + 1;
  }
  await git(trees.root, "worktree", "prune");
}
