/**
 * Where the time of a step goes, stage by stage, in the best version and in the reference on the same device. It says
 * what a round works on: the stage that loses most against the reference, not the one that merely looks slow.
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcess } from "@tack/devkit";

/** Microseconds, or any other unit that is the same throughout. */
interface Both {
  ours: number;
  reference: number;
}
export interface Profile {
  systems: { name: string; step: Both; stages: (Both & { name: string })[] }[];
}

const isBoth = (value: unknown): value is Both => ["ours", "reference"].every((key) => Number.isFinite((value as Record<string, unknown> | undefined)?.[key]));

function profileOf(said: string): Profile {
  const { systems } = JSON.parse(said.trim().split(/\r?\n/).at(-1) ?? "") as Partial<Profile>;
  if (!Array.isArray(systems) || systems.length === 0 || !systems.every(({ name, step, stages }) => name && isBoth(step) && step.ours > 0 && Array.isArray(stages) && stages.length > 0 && stages.every((stage) => stage.name && isBoth(stage)))) {
    throw new Error("its last line has no systems with a step and stages");
  }
  return { systems };
}

const fileOf = (records: string, commit: string): string => join(records, `profile-${commit}.json`);

export const readProfile = (records: string, commit: string): Profile | undefined =>
  existsSync(fileOf(records, commit)) ? (JSON.parse(readFileSync(fileOf(records, commit), "utf8")) as Profile) : undefined;

/** Profiles `commit`, which is checked out in `candidate`; a commit is profiled once. */
export async function profile(
  command: string,
  { cwd, candidate, commit, records, signal, timeoutMs }: { cwd: string; candidate: string; commit: string; records: string; signal: AbortSignal; timeoutMs: number },
): Promise<Profile> {
  const known = readProfile(records, commit);
  if (known) return known;
  const { code, stdout, stderr, stopped } = await runProcess(["sh", "-c", command], {
    cwd,
    signal,
    timeoutMs,
    maxOutput: 64 * 2 ** 20,
    env: { ...process.env, HONE_CANDIDATE_CWD: candidate, HONE_CANDIDATE_COMMIT: commit },
  });
  signal.throwIfAborted();
  if (code !== 0) throw new Error(`the profile ended with ${stopped ?? code}: ${(stderr.trim() || stdout.trim()).slice(-1000)}`);
  const found = profileOf(stdout);
  writeFileSync(fileOf(records, commit), `${JSON.stringify(found)}\n`);
  return found;
}

/** The stages, the largest loss first. `loss`: the part of a step, as the mean of the systems, that goes if the stage becomes as fast as in the reference. */
export function losses({ systems }: Profile): { name: string; loss: number }[] {
  const names = [...new Set(systems.flatMap(({ stages }) => stages.map(({ name }) => name)))];
  return names
    .map((name) => ({
      name,
      loss: systems.reduce((sum, { step, stages }) => sum + stages.filter((stage) => stage.name === name).reduce((lost, { ours, reference }) => lost + ours - reference, 0) / step.ours, 0) / systems.length,
    }))
    .toSorted((a, b) => b.loss - a.loss);
}

/** For the agents and the board: each stage, ours / the reference, for each system. */
export function profileText(found: Profile, oracle: string): string {
  const { systems } = found;
  const both = ({ ours, reference }: Both): string => `${ours.toFixed(1)} / ${reference.toFixed(1)}`;
  return [
    `| stage | ${systems.map(({ name }) => `${name}: ours / ${oracle}`).join(" | ")} | of our step lost to ${oracle} |`,
    `|---|${systems.map(() => "---").join("|")}|---|`,
    `| whole step | ${systems.map(({ step }) => both(step)).join(" | ")} | |`,
    ...losses(found).map(({ name, loss }) => `| ${name} | ${systems.map(({ stages }) => both(stages.find((stage) => stage.name === name) ?? { ours: 0, reference: 0 })).join(" | ")} | ${(loss * 100).toFixed(1)}% |`),
  ].join("\n");
}
