/** Starts, stops and carries on the runs of this process, and clears their worktrees however they end. */
import { statSync } from "node:fs";
import { resolve } from "node:path";
import { delegate, type DelegateHost, must, projectRoot } from "@tack/devkit";
import { addLog } from "./log.js";
import { honeLoop } from "./loop.js";
import { type HoneStore, newRunId, type RunChanges } from "./store.js";
import { Trees } from "./trees.js";
import { DEFAULTS, type HoneRun, type HoneSettings, type VerifierProtocol } from "./types.js";
import { lockVerifier } from "./verifier.js";

export interface StartRequest extends Partial<HoneSettings> {
  target: string;
  goal?: string;
  sessionId: string;
  cwd: string;
  provider: string;
  agents?: number;
  /** The commit or branch to begin at; the checked-out one by default. */
  base?: string;
  /** A directory with all that the verifier needs; it is copied and locked. */
  verifierDir: string;
  verifierCommand: string;
  oracle?: string;
  device?: string;
  invariants?: VerifierProtocol["invariants"];
}

interface Live {
  abort: AbortController;
  ending: boolean;
  done: Promise<void>;
}

const COUNTS = ["rounds", "hours", "patience", "agentMinutes", "verifierMinutes"] as const;

function settingsOf(request: StartRequest): HoneSettings {
  const settings = Object.fromEntries(Object.entries(DEFAULTS).map(([key, value]) => [key, request[key as keyof HoneSettings] ?? value])) as unknown as HoneSettings;
  if (request.model) settings.model = request.model;
  if (request.effort) settings.effort = request.effort;
  if (request.profile) settings.profile = request.profile;
  for (const key of COUNTS) if (!(settings[key] > 0)) throw new Error(`${key} must be more than 0`);
  if (!(settings.repairs >= 0) || !(settings.minGain >= 0)) throw new Error("repairs and minGain must be 0 or more");
  return settings;
}

const agentsOf = ({ agents = 4 }: StartRequest): number => {
  if (!Number.isInteger(agents) || agents < 1 || agents > 32) throw new Error("agents must be a whole number from 1 to 32");
  return agents;
};

export class Runner {
  private readonly live = new Map<string, Live>();
  private readonly ask: ReturnType<typeof delegate>;

  constructor(
    host: DelegateHost,
    private readonly store: HoneStore,
    private readonly log: { info(message: string): void; warn(message: string): void },
  ) {
    this.ask = delegate(host);
  }

  async start(request: StartRequest): Promise<HoneRun> {
    const { target, goal, sessionId, provider, verifierDir, verifierCommand } = request;
    const cwd = projectRoot(request.cwd);
    const settings = settingsOf(request);
    const agents = agentsOf(request);
    const source = resolve(cwd, verifierDir);
    if (!statSync(source, { throwIfNoEntry: false })?.isDirectory()) throw new Error(`the verifier's directory ${source} does not exist`);
    const base = await must(cwd, "rev-parse", "--verify", "--end-of-options", `${request.base || "HEAD"}^{commit}`);
    const id = newRunId(target);
    const trees = new Trees(cwd, id);
    const run = this.store.create({
      id,
      target,
      goal: goal?.trim() || `Make ${target} faster without losing accuracy`,
      sessionId,
      cwd,
      provider,
      base,
      branch: trees.best,
      settings,
      agents,
      verifier: {
        ...lockVerifier(source, trees.records),
        command: verifierCommand,
        device: request.device ?? "this machine",
        oracle: request.oracle ?? "reference",
        invariants: request.invariants ?? [],
      },
    });
    this.launch(run);
    return run;
  }

  /** Goes on from the best version, with the board and the versions it has; `changes` are for the agents that start from now on, and more rounds. */
  resume(id: string, changes: RunChanges = {}): HoneRun {
    const run = this.store.get(id);
    if (run === undefined) throw Object.assign(new Error(`Hone run "${id}" not found.`), { status: 404 });
    const rounds = changes.rounds ?? run.settings.rounds;
    if (!this.live.has(id) && run.round >= rounds) throw new Error(`${id} has done ${run.round} rounds: say with \`rounds\` how many there are to be in all`);
    const { provider, settings } = this.store.change(id, changes);
    if (changes.provider || changes.model || changes.effort) addLog(new Trees(run.cwd, id).records, "hone", `From here on ${[provider, settings.model, settings.effort].filter(Boolean).join(", ")}`);
    if (this.live.has(id)) return this.store.setStatus(id, "running");
    this.launch(this.store.setStatus(id, "running", "starting"));
    return this.store.get(id)!;
  }

  pause(id: string): HoneRun {
    this.its(id);
    return this.store.setStatus(id, "paused");
  }

  /** Now: what agents are at is kept as patches. */
  async stop(id: string, why = "stopped by the user"): Promise<HoneRun> {
    const { abort, done } = this.its(id);
    abort.abort(new Error(why));
    await done;
    return this.store.get(id)!;
  }

  /** After this round. */
  finish(id: string): HoneRun {
    this.its(id).ending = true;
    return this.store.setStatus(id, "running");
  }

  tighten(id: string, source: string, changes: Partial<Pick<VerifierProtocol, "command" | "device" | "invariants" | "changelog">>): HoneRun {
    const run = this.store.get(id);
    if (run === undefined) throw Object.assign(new Error(`Hone run "${id}" not found.`), { status: 404 });
    // The present copy may be in use: each version of the verifier has its own.
    const locked = lockVerifier(resolve(run.cwd, source), new Trees(run.cwd, id).records, `verifier-v${run.verifier.version + 1}`);
    return this.store.tighten(id, { ...changes, ...locked });
  }

  /** Goes on with the runs that the last process of Tack left: its agents are gone, so their worktrees go too. */
  async recover(): Promise<void> {
    for (const run of this.store.list()) {
      if ((run.status !== "running" && run.status !== "paused") || this.live.has(run.id)) continue;
      this.store.active(run.id, -Infinity);
      await this.clear(run.id, run.cwd);
      this.launch(run);
    }
  }

  async close(): Promise<void> {
    await Promise.all(
      [...this.live].map(async ([id, { abort, done }]) => {
        const { status } = this.store.get(id)!;
        abort.abort(new Error("Tack was stopped"));
        await done;
        // So the next start goes on with it.
        this.store.setStatus(id, status);
      }),
    );
  }

  private its(id: string): Live {
    const live = this.live.get(id);
    if (live === undefined) throw Object.assign(new Error(`${id} is not at work`), { status: 409 });
    return live;
  }

  private async clear(id: string, cwd: string): Promise<void> {
    const trees = new Trees(cwd, id);
    // Also a version that was accepted after the last round ended.
    const { versions, bestVersionId } = this.store.get(id)!;
    const best = versions.find((version) => version.id === bestVersionId && version.ok && version.invalidatedBy === undefined);
    if (best?.commit) await trees.keep(best.commit);
    const left = await trees.clear().catch((error: unknown) => [String(error)]);
    for (const one of left) this.log.warn(`${id}: left on disk: ${one}`);
  }

  private launch({ id, cwd, sessionId }: HoneRun): void {
    const abort = new AbortController();
    const live: Live = { abort, ending: false, done: Promise.resolve() };
    this.live.set(id, live);
    live.done = (async () => {
      try {
        await honeLoop({
          store: this.store,
          id,
          trees: new Trees(cwd, id),
          signal: abort.signal,
          ending: () => live.ending,
          ask: async (task) => (await this.ask(sessionId, { ...task, provider: this.store.get(id)!.provider })).structured,
        });
        const { bestVersionId } = this.store.get(id)!;
        this.store.setStatus(id, "completed", `best ${bestVersionId}`);
      } catch (error) {
        const why = error instanceof Error ? error.message : String(error);
        this.store.setStatus(id, abort.signal.aborted ? "stopped" : "failed", why);
        if (!abort.signal.aborted) this.log.warn(`${id}: ${why}`);
      } finally {
        await this.clear(id, cwd);
        this.live.delete(id);
      }
    })();
  }
}
