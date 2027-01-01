/**
 * Persistent store for `@tack/hone` runs (`$TACK_HOME/hone/runs.json`).
 * Computes geometric-mean speedup scores, monotonic Pareto frontiers, and
 * protocol-tightening invalidations atomically via `@tack/lab`.
 */
import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { resolveTackHome } from "@tack/devkit";
import { readState, writeAtomic } from "@tack/lab";
import type { BoardKind, BoardPost, HoldoutResult, HoneRun, HoneStatus, HoneVersion, PhysicsCheck, SystemScore, VerifierProtocol } from "./types.js";

export const honePath = (): string => join(resolveTackHome(process.env), "hone", "runs.json");

/** Geometric mean of positive speed ratios; falls back to 1 when empty. */
export function geomean(systems: readonly Pick<SystemScore, "ratio">[]): number {
  const valid = systems.map((s) => s.ratio).filter((r) => Number.isFinite(r) && r > 0);
  if (valid.length === 0) return 1;
  const sumLog = valid.reduce((sum, r) => sum + Math.log(r), 0);
  return Math.round(Math.exp(sumLog / valid.length) * 100) / 100;
}

/** Recompute frontier flags, best score, and baseline from the ordered version list. */
export function recomputeFrontier(run: HoneRun): HoneRun {
  let best = 0;
  let bestId: string | undefined;
  const versions = run.versions.map((v) => {
    const valid = v.ok && v.invalidatedBy === undefined;
    const isNewBest = valid && v.score > best;
    if (isNewBest) {
      best = v.score;
      bestId = v.id;
    }
    return { ...v, frontier: isNewBest };
  });
  const baseline = versions.find((v) => v.ok && v.invalidatedBy === undefined)?.score ?? run.baselineScore;
  return {
    ...run,
    versions,
    baselineScore: baseline,
    bestScore: best || baseline,
    bestVersionId: bestId,
  };
}

export interface CreateRunInput {
  target: string;
  goal?: string;
  sessionId: string;
  cwd: string;
  provider: string;
  agents?: number;
  oracle?: string;
  device?: string;
  verifierCommand?: string;
  baselineScore?: number;
  invariants?: { name: string; limit: string }[];
  holdoutScope?: string;
}

export interface SubmitVersionInput {
  id?: string;
  hours?: number;
  score?: number;
  ok: boolean;
  commit?: string;
  author: string;
  title: string;
  note?: string;
  parents?: string[];
  systems?: SystemScore[];
  checks?: PhysicsCheck[];
  holdout?: HoldoutResult;
}

export interface HoneStore {
  list(sessionId?: string | null): HoneRun[];
  get(id: string): HoneRun | undefined;
  create(input: CreateRunInput): HoneRun;
  submit(runId: string, input: SubmitVersionInput): HoneRun;
  post(runId: string, post: { kind: BoardKind; agent: string; text: string; version?: string; hours?: number }): HoneRun;
  tightenVerifier(runId: string, update: Partial<Pick<VerifierProtocol, "digest" | "command" | "device" | "invariants" | "holdoutScope" | "changelog">> & { invalidateIds?: string[] }): HoneRun;
  promote(runId: string, versionId: string): HoneRun;
  setStatus(runId: string, status: HoneStatus): HoneRun;
}

export function createHoneStore(path?: string, warn: (message: string) => void = () => undefined): HoneStore {
  const loaded =
    (path &&
      readState<{ runs?: HoneRun[] }>(
        path,
        warn,
        (data) => typeof data === "object" && data !== null && Array.isArray((data as { runs?: unknown }).runs),
      )?.runs) ||
    [];
  const runs = new Map<string, HoneRun>(loaded.map((r) => [r.id, recomputeFrontier(r)]));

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
    const updated = recomputeFrontier({ ...run, updatedAt: new Date().toISOString() });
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
    create: (input) => {
      const now = new Date().toISOString();
      const id = `${input.target.replace(/[^a-z0-9/_-]+/gi, "-").replace(/^-|-$/g, "") || "hone"}-${randomUUID().slice(0, 6)}`;
      const baseScore = input.baselineScore ?? 1.0;
      const run: HoneRun = {
        id,
        target: input.target,
        goal: input.goal?.trim() || `Optimize ${input.target} against ${input.oracle ?? "reference oracle"}`,
        sessionId: input.sessionId,
        cwd: input.cwd,
        provider: input.provider,
        status: "running",
        agents: { active: Math.min(input.agents ?? 8, 8), max: input.agents ?? 8 },
        baselineScore: baseScore,
        bestScore: baseScore,
        bestVersionId: "v0",
        startedAt: now,
        updatedAt: now,
        verifier: {
          version: 1,
          digest: `sha256:${randomUUID().replaceAll("-", "").slice(0, 12)}`,
          command: input.verifierCommand,
          device: input.device ?? "molq · dedicated GPU",
          oracle: input.oracle ?? "reference",
          invariants: input.invariants ?? [
            { name: "Accuracy RMSE", limit: "≤ 1.0× tolerance" },
            { name: "Conservation / stability", limit: "≤ 1.0× drift limit" },
          ],
          holdoutScope: input.holdoutScope ?? "Undisclosed holdout suite",
          updatedAt: now,
        },
        versions: [
          {
            id: "v0",
            hours: 0,
            score: baseScore,
            ok: true,
            frontier: true,
            marginPct: 0,
            protocol: 1,
            author: "baseline",
            title: `Baseline (${input.target})`,
            note: "Initial reference measurement before agent optimization.",
            parents: [],
            systems: [],
            checks: [],
            at: now,
          },
        ],
        board: [],
      };
      return save(run);
    },
    submit: (runId, input) => {
      const run = requireRun(runId);
      const now = new Date().toISOString();
      const nextNum = run.versions.length;
      const id = input.id?.trim() || `v${nextNum}`;
      const systems = input.systems ?? [];
      const checks = input.checks ?? [];
      const computedScore = input.score ?? (systems.length > 0 ? geomean(systems) : run.bestScore);
      const marginPct = checks.length > 0 ? Math.round(Math.max(...checks.map((c) => c.marginPct))) : 0;
      const hours = input.hours ?? Math.round(((Date.now() - Date.parse(run.startedAt)) / 3_600_000) * 10) / 10;
      const version: HoneVersion = {
        id,
        hours: Math.max(0, hours),
        score: computedScore,
        ok: input.ok && checks.every((c) => c.ok),
        frontier: false,
        marginPct,
        protocol: run.verifier.version,
        commit: input.commit,
        author: input.author,
        title: input.title,
        note: input.note ?? "",
        parents: input.parents ?? (run.bestVersionId ? [run.bestVersionId] : []),
        systems,
        checks,
        holdout: input.holdout,
        at: now,
      };
      return save({ ...run, versions: [...run.versions, version] });
    },
    post: (runId, input) => {
      const run = requireRun(runId);
      const now = new Date().toISOString();
      const hours = input.hours ?? Math.round(((Date.now() - Date.parse(run.startedAt)) / 3_600_000) * 10) / 10;
      const entry: BoardPost = {
        id: randomUUID().slice(0, 8),
        kind: input.kind,
        version: input.version,
        agent: input.agent,
        hours: Math.max(0, hours),
        text: input.text.trim(),
        at: now,
      };
      return save({ ...run, board: [entry, ...run.board] });
    },
    tightenVerifier: (runId, update) => {
      const run = requireRun(runId);
      const nextVersion = run.verifier.version + 1;
      const now = new Date().toISOString();
      const invalidated = new Set(update.invalidateIds ?? []);
      const versions = run.versions.map((v) =>
        invalidated.has(v.id) ? { ...v, ok: false, invalidatedBy: nextVersion } : v,
      );
      const verifier: VerifierProtocol = {
        ...run.verifier,
        version: nextVersion,
        digest: update.digest ?? `sha256:${randomUUID().replaceAll("-", "").slice(0, 12)}`,
        command: update.command ?? run.verifier.command,
        device: update.device ?? run.verifier.device,
        invariants: update.invariants ?? run.verifier.invariants,
        holdoutScope: update.holdoutScope ?? run.verifier.holdoutScope,
        changelog: update.changelog ?? run.verifier.changelog,
        updatedAt: now,
      };
      return save({ ...run, verifier, versions });
    },
    promote: (runId, versionId) => {
      const run = requireRun(runId);
      const target = run.versions.find((v) => v.id === versionId);
      if (!target) throw Object.assign(new Error(`Version "${versionId}" not found in ${runId}.`), { status: 404 });
      if (!target.ok || target.invalidatedBy !== undefined) throw Object.assign(new Error(`Version "${versionId}" is not verified and cannot be promoted.`), { status: 422 });
      return save({ ...run, promotedVersionId: versionId });
    },
    setStatus: (runId, status) => {
      const run = requireRun(runId);
      const active = status === "running" ? run.agents.max : 0;
      return save({ ...run, status, agents: { ...run.agents, active } });
    },
  };
}
