/**
 * The verifier of a run. Its directory is copied beside the run's records when
 * the run starts and from then on named by the SHA-256 of all its files: before
 * and after each use the copy is compared with that, and a run whose verifier changed ends.
 * It judges a clean checkout of a commit, never the worktree of an agent.
 */
import { createHash } from "node:crypto";
import { cpSync, lstatSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join, resolve } from "node:path";
import { FatalRunError, runProcess } from "@tack/devkit";
import type { PhysicsCheck, SystemScore } from "./types.js";

export interface VerifierVerdict {
  ok: boolean;
  systems: SystemScore[];
  checks: PhysicsCheck[];
  note?: string;
}

const GENERATED = new Set(["__pycache__", ".git"]);

export function digestOf(dir: string): string {
  const hash = createHash("sha256");
  const walk = (at: string, name: string): void => {
    const stat = lstatSync(at);
    if (stat.isSymbolicLink()) throw new Error(`${name} is a link: a verifier holds its own files`);
    if (stat.isDirectory()) {
      for (const one of readdirSync(at).filter((entry) => !GENERATED.has(entry)).sort()) walk(join(at, one), `${name}/${one}`);
    } else hash.update(`${name}\0${stat.mode & 0o111 ? "x" : "-"}\0${stat.size}\0`).update(readFileSync(at));
  };
  walk(dir, "");
  return `sha256:${hash.digest("hex")}`;
}

/** Copies the verifier to where the run keeps it; returns the directory and its digest. */
export function lockVerifier(source: string, records: string, name = "verifier-v1"): { dir: string; digest: string } {
  const dir = join(records, name);
  rmSync(dir, { recursive: true, force: true });
  cpSync(resolve(source), dir, { recursive: true, filter: (path) => !GENERATED.has(path.split("/").at(-1)!) });
  return { dir, digest: digestOf(dir) };
}

const text = (value: unknown): value is string => typeof value === "string" && value !== "";
const number = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function verdictOf(line: string): VerifierVerdict {
  const said = JSON.parse(line) as Partial<VerifierVerdict>;
  const { systems, checks } = said;
  if (!Array.isArray(systems) || systems.length === 0 || !systems.some(({ holdout }) => !holdout) || !systems.every(({ name, ratio }) => text(name) && number(ratio) && ratio > 0)) throw new Error("no speed of any system");
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every(({ name, marginPct, ok }) => text(name) && number(marginPct) && typeof ok === "boolean")) throw new Error("no physics check");
  return { ok: said.ok === true && checks.every(({ ok }) => ok), systems, checks, note: said.note };
}

/**
 * Runs `command` in the locked directory. `HONE_CANDIDATE_CWD` and `HONE_CANDIDATE_COMMIT` name what it judges;
 * `HONE_STAGE` is `quick` for a candidate and `full` for the start and the last version. Its last line on stdout is the verdict as JSON. A program that fails, or
 * says nothing that can be read, accepts nothing.
 */
export async function runVerifier(
  { command, dir, digest }: { command: string; dir: string; digest: string },
  { candidate, commit, full, signal, timeoutMs }: { candidate: string; commit: string; full: boolean; signal?: AbortSignal; timeoutMs?: number },
): Promise<VerifierVerdict> {
  const intact = () => {
    if (digestOf(dir) !== digest) throw new FatalRunError(`the locked verifier in ${dir} was changed`);
  };
  intact();
  const { code, stdout, stderr, stopped } = await runProcess(["sh", "-c", command], {
    cwd: dir,
    signal,
    timeoutMs,
    // Only the end of stdout counts, and runProcess keeps its head.
    maxOutput: 64 * 2 ** 20,
    env: { ...process.env, HONE_CANDIDATE_CWD: candidate, HONE_CANDIDATE_COMMIT: commit, HONE_STAGE: full ? "full" : "quick", PYTHONDONTWRITEBYTECODE: "1" },
  });
  signal?.throwIfAborted();
  intact();
  const refused = (why: string): VerifierVerdict => ({ ok: false, systems: [], checks: [], note: `${why}: ${(stderr.trim() || stdout.trim()).slice(-2000)}` });
  if (stopped !== undefined) return refused(`the verifier was ended (${stopped})`);
  const last = stdout.trim().split(/\r?\n/).at(-1) ?? "";
  try {
    const verdict = verdictOf(last);
    return code === 0 ? verdict : { ...verdict, ok: false, note: verdict.note ?? `the verifier exited with ${code}` };
  } catch (error) {
    return refused(`the verifier exited with ${code} and no verdict (${error instanceof Error ? error.message : String(error)})`);
  }
}
