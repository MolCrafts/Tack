/**
 * The verifier of a run. Its directory is copied beside the run's records when
 * the run starts and from then on named by the SHA-256 of all its files: before
 * and after each use the copy is compared with that, and a run whose verifier changed ends.
 * Each commit is judged once: an agent runs the judgement of its own commit with `judgeScript`, and Hone takes that result.
 */
import { createHash } from "node:crypto";
import { cpSync, existsSync, lstatSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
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
  if (!Array.isArray(systems) || systems.length === 0 || !systems.every(({ name, ratio }) => text(name) && number(ratio) && ratio > 0)) throw new Error("no speed of any system");
  if (!Array.isArray(checks) || checks.length === 0 || !checks.every(({ name, marginPct, ok }) => text(name) && number(marginPct) && typeof ok === "boolean")) throw new Error("no physics check");
  return { ok: said.ok === true && checks.every(({ ok }) => ok), systems, checks, note: said.note };
}

const lastLine = (said: string): string => said.trim().split(/\r?\n/).at(-1) ?? "";

interface Locked {
  command: string;
  dir: string;
  digest: string;
  version: number;
}

function intact({ dir, digest }: Pick<Locked, "dir" | "digest">): void {
  if (digestOf(dir) !== digest) throw new FatalRunError(`the locked verifier in ${dir} was changed`);
}

const resultOf = (records: string, commit: string, version: number): string => join(records, `judged-${commit}-v${version}.txt`);

/** Writes the program with which an agent judges the commit of its worktree; returns its path. */
export function judgeScript(records: string, { command, dir, version }: Locked): string {
  const path = join(records, "judge.sh");
  writeFileSync(
    path,
    `# Judges the commit that is checked out where it is called, once: sh ${path}
set -eu
HONE_CANDIDATE_CWD=$(git rev-parse --show-toplevel)
HONE_CANDIDATE_COMMIT=$(git rev-parse HEAD)
[ -z "$(git status --porcelain)" ] || { echo "commit first: only a commit is judged" >&2; exit 2; }
export HONE_CANDIDATE_CWD HONE_CANDIDATE_COMMIT PYTHONDONTWRITEBYTECODE=1
result='${records}'/judged-$HONE_CANDIDATE_COMMIT-v${version}.txt
[ ! -e "$result" ] || { cat "$result"; exit 0; }
cd '${dir}'
{
${command}
} | tee "$result.part"
case $(grep . "$result.part" | tail -n 1) in
  "{"*) mv "$result.part" "$result" ;;
  *) rm "$result.part"; echo "the verifier gave no verdict: run it again" >&2; exit 1 ;;
esac
`,
  );
  return path;
}

/** What the judgement of `commit` said; undefined if its author ran none. */
export function judged(records: string, commit: string, locked: Locked): VerifierVerdict | undefined {
  intact(locked);
  const path = resultOf(records, commit, locked.version);
  if (!existsSync(path)) return undefined;
  const said = readFileSync(path, "utf8");
  try {
    return verdictOf(lastLine(said));
  } catch (error) {
    rmSync(path);
    return { ok: false, systems: [], checks: [], note: `the verifier gave no verdict (${error instanceof Error ? error.message : String(error)}): ${said.trim().slice(-2000)}` };
  }
}

/**
 * Runs `command` in the locked directory, for the version a run starts from. `HONE_CANDIDATE_CWD` and `HONE_CANDIDATE_COMMIT` name what it judges. Its last line on stdout is the verdict as JSON. A program that fails, or
 * says nothing that can be read, accepts nothing.
 */
export async function runVerifier(
  { command, dir, digest }: { command: string; dir: string; digest: string },
  { candidate, commit, signal, timeoutMs }: { candidate: string; commit: string; signal?: AbortSignal; timeoutMs?: number },
): Promise<VerifierVerdict> {
  intact({ dir, digest });
  const { code, stdout, stderr, stopped } = await runProcess(["sh", "-c", command], {
    cwd: dir,
    signal,
    timeoutMs,
    // Only the end of stdout counts, and runProcess keeps its head.
    maxOutput: 64 * 2 ** 20,
    env: { ...process.env, HONE_CANDIDATE_CWD: candidate, HONE_CANDIDATE_COMMIT: commit, PYTHONDONTWRITEBYTECODE: "1" },
  });
  signal?.throwIfAborted();
  intact({ dir, digest });
  const refused = (why: string): VerifierVerdict => ({ ok: false, systems: [], checks: [], note: `${why}: ${(stderr.trim() || stdout.trim()).slice(-2000)}` });
  if (stopped !== undefined) return refused(`the verifier was ended (${stopped})`);
  try {
    const verdict = verdictOf(lastLine(stdout));
    return code === 0 ? verdict : { ...verdict, ok: false, note: verdict.note ?? `the verifier exited with ${code}` };
  } catch (error) {
    return refused(`the verifier exited with ${code} and no verdict (${error instanceof Error ? error.message : String(error)})`);
  }
}
