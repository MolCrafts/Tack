/**
 * Persistent store for `@tack/hone` runs (`$TACK_HOME/hone/runs.json`).
 * Each change is written at once via `@tack/lab`, with the best version of the run.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveTackHome } from "@tack/devkit";
import { readState, writeAtomic } from "@tack/lab";
import { better } from "./general.js";
import type { BoardKind, BoardPost, HoneRun, HoneSettings, HoneStatus, HoneVersion, VerifierProtocol } from "./types.js";
import type { VerifierVerdict } from "./verifier.js";

export const honePath = (): string => join(resolveTackHome(process.env), "hone", "runs.json");

/** The best version: each that counts is held against the best before it, system by system. */
export function withBest(run: HoneRun): HoneRun {
  let best: HoneVersion | undefined;
  for (const version of run.versions) {
    if (version.ok && version.invalidatedBy === undefined && (best === undefined || better(version.systems, best.systems))) best = version;
  }
  return { ...run, bestVersionId: best?.id };
}

export interface CreateRunInput extends Pick<HoneRun, "id" | "target" | "goal" | "sessionId" | "cwd" | "provider" | "base" | "branch" | "settings"> {
  agents: number;
  verifier: Omit<VerifierProtocol, "version" | "updatedAt">;
}

/** What the verifier said of a commit: the only way a version comes into a run. */
export interface SubmitVersionInput extends Pick<HoneVersion, "author" | "title" | "note" | "parents" | "round" | "protocol" | "scope" | "review"> {
  commit: string;
  verdict: VerifierVerdict;
}

/** What may change when a run goes on. A model belongs to its provider: a new provider without one begins with its own. */
export type RunChanges = Partial<Pick<HoneSettings, "model" | "effort" | "notes" | "profile" | "rounds"> & Pick<HoneRun, "provider">>;

export interface HoneStore {
  list(sessionId?: string | null): HoneRun[];
  get(id: string): HoneRun | undefined;
  create(input: CreateRunInput): HoneRun;
  submit(runId: string, input: SubmitVersionInput): HoneRun;
  post(runId: string, post: { kind: BoardKind; agent: string; text: string; version?: string }): HoneRun;
  tighten(runId: string, verifier: Partial<VerifierProtocol> & Pick<VerifierProtocol, "dir" | "digest">): HoneRun;
  /** A version that an older verifier accepted does not count until the present one has judged it. */
  invalidate(runId: string, versionId: string): HoneRun;
  promote(runId: string, versionId: string): HoneRun;
  setStatus(runId: string, status: HoneStatus, stage?: string): HoneRun;
  stage(runId: string, stage: string, round?: number): HoneRun;
  /** For the agents that start from now on, and how many rounds there are in all. */
  change(runId: string, changes: RunChanges): HoneRun;
  /** So many more agents are at work. */
  active(runId: string, change: number): HoneRun;
}

export const newRunId = (target: string): string => `${target.replace(/[^a-z0-9/_-]+/gi, "-").replace(/^-|-$/g, "") || "hone"}-${randomUUID().slice(0, 6)}`;

const hoursOf = (run: HoneRun): number => Math.round((Math.max(0, Date.now() - Date.parse(run.startedAt)) / 3_600_000) * 10) / 10;

export function createHoneStore(path?: string, warn: (message: string) => void = () => undefined): HoneStore {
  const loaded =
    (path &&
      readState<{ runs?: HoneRun[] }>(
        path,
        warn,
        (data) => typeof data === "object" && data !== null && Array.isArray((data as { runs?: unknown }).runs),
      )?.runs) ||
    [];
  const runs = new Map<string, HoneRun>(loaded.map((r) => [r.id, withBest(r)]));

  const persist = () => {
    if (!path) return;
    writeAtomic(path, `${JSON.stringify({ version: 1, runs: [...runs.values()] }, null, 2)}\n`);
  };

  const requireRun = (id: string): HoneRun => {
    const found = runs.get(id);
    if (!found) throw Object.assign(new Error(`Hone run "${id}" not found.`), { status: 404 });
    return found;
  };

  const save = (run: HoneRun): HoneRun => {
    const updated = withBest({ ...run, updatedAt: new Date().toISOString() });
    runs.set(updated.id, updated);
    persist();
    return updated;
  };

  return {
    list: (sessionId) =>
      [...runs.values()]
        .filter((r) => !sessionId || r.sessionId === sessionId)
        .toSorted((a, b) => b.updatedAt.localeCompare(a.updatedAt)),
    get: (id) => runs.get(id),
    create: ({ agents, verifier, ...input }) => {
      const now = new Date().toISOString();
      return save({
        ...input,
        status: "running",
        stage: "starting",
        round: 0,
        agents: { active: 0, max: agents },
        startedAt: now,
        updatedAt: now,
        verifier: { ...verifier, version: 1, updatedAt: now },
        versions: [],
        board: [],
      });
    },
    submit: (runId, { verdict: { ok, systems, checks }, ...input }) => {
      const run = requireRun(runId);
      const version: HoneVersion = {
        ...input,
        id: `v${run.versions.length}`,
        hours: hoursOf(run),
        ok,
        marginPct: Math.round(Math.max(0, ...checks.map(({ marginPct }) => marginPct))),
        systems,
        checks,
        at: new Date().toISOString(),
      };
      return save({ ...run, versions: [...run.versions, version] });
    },
    post: (runId, { text, ...input }) => {
      const run = requireRun(runId);
      const entry: BoardPost = { ...input, id: randomUUID().slice(0, 8), hours: hoursOf(run), text: text.trim(), at: new Date().toISOString() };
      return save({ ...run, board: [entry, ...run.board] });
    },
    tighten: (runId, verifier) => {
      const run = requireRun(runId);
      return save({ ...run, verifier: { ...run.verifier, ...verifier, version: run.verifier.version + 1, updatedAt: new Date().toISOString() } });
    },
    invalidate: (runId, versionId) => {
      const run = requireRun(runId);
      return save({ ...run, versions: run.versions.map((v) => (v.id === versionId ? { ...v, invalidatedBy: run.verifier.version } : v)) });
    },
    promote: (runId, versionId) => {
      const run = requireRun(runId);
      const target = run.versions.find((v) => v.id === versionId);
      if (!target) throw Object.assign(new Error(`Version "${versionId}" not found in ${runId}.`), { status: 404 });
      if (!target.ok || target.invalidatedBy !== undefined) throw Object.assign(new Error(`Version "${versionId}" is not verified and cannot be promoted.`), { status: 422 });
      return save({ ...run, promotedVersionId: versionId });
    },
    setStatus: (runId, status, stage) => {
      const run = requireRun(runId);
      return save({ ...run, status, ...(stage !== undefined && { stage }) });
    },
    change: (runId, { provider, ...settings }) => {
      const run = requireRun(runId);
      const said = Object.fromEntries(Object.entries(settings).filter(([, value]) => value !== undefined));
      const { model, ...rest } = run.settings;
      const same = provider === undefined || provider === run.provider;
      return save({ ...run, provider: provider ?? run.provider, settings: { ...rest, ...(same && model && { model }), ...said } });
    },
    stage: (runId, stage, round) => {
      const run = requireRun(runId);
      return save({ ...run, stage, ...(round !== undefined && { round }) });
    },
    active: (runId, change) => {
      const run = requireRun(runId);
      return save({ ...run, agents: { ...run.agents, active: Math.max(0, run.agents.active + change) } });
    },
  };
}
