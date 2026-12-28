/**
 * How busy the machines are, from samples that whoever can see a machine
 * appends: files `*.jsonl` in one directory (`~/.tack/autodev/load`), one
 * sample per line:
 *
 *   {"at":"2026-12-25T08:00:00Z","kind":"cpu","machine":"testbox","units":751,"busy":37,"seconds":60}
 *
 * `busy` is a percentage of all `units` (threads of a machine, or the GPU of
 * one job) over the `seconds` the sample stands for. A GPU counts as in use
 * while something samples it. `tack autodev report --every` adds this host's
 * CPU itself.
 */
import { appendFileSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { join, resolve } from "node:path";
import { resolveTackHome } from "@tack/devkit";

export interface LoadSample {
  at: string;
  kind: "cpu" | "gpu";
  machine: string;
  units: number;
  busy: number;
  seconds: number;
}

export interface MachineLoad {
  kind: "cpu" | "gpu";
  machine: string;
  /** Threads of the machine, or GPUs in use at the same time on average. */
  units: number;
  /** Percent, over the time that was sampled. */
  busy: number;
  peak: number;
}

export const loadDirectory = (dir?: string): string => (dir === undefined ? join(resolveTackHome(), "autodev", "load") : resolve(dir));

const isSample = (value: unknown): value is LoadSample => {
  const s = value as LoadSample | null;
  return typeof s === "object" && s !== null && (s.kind === "cpu" || s.kind === "gpu") && typeof s.machine === "string" && !Number.isNaN(Date.parse(s.at)) && [s.units, s.busy, s.seconds].every(Number.isFinite);
};

export function readLoad(dir: string): LoadSample[] {
  let files;
  try {
    files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  } catch {
    return [];
  }
  return files.flatMap((name) =>
    readFileSync(join(dir, name), "utf8").split("\n").flatMap((line) => {
      try {
        const sample: unknown = line === "" ? undefined : JSON.parse(line);
        return isSample(sample) ? [sample] : [];
      } catch {
        // A line being written right now.
        return [];
      }
    }),
  );
}

/** Per machine, over [from, to] in milliseconds. */
export function machineLoad(samples: readonly LoadSample[], from: number, to: number): MachineLoad[] {
  const inside = samples.filter((s) => Date.parse(s.at) >= from && Date.parse(s.at) <= to);
  return [...Map.groupBy(inside, (s) => `${s.kind} ${s.machine}`).values()]
    .map((of): MachineLoad => {
      const { kind, machine } = of[0]!;
      const covered = of.reduce((sum, s) => sum + s.seconds * s.units, 0);
      return {
        kind,
        machine,
        units: kind === "cpu" ? of.at(-1)!.units : Math.round((covered / Math.max((to - from) / 1000, 1)) * 10) / 10,
        busy: Math.round(of.reduce((sum, s) => sum + s.busy * s.seconds * s.units, 0) / Math.max(covered, 1)),
        peak: Math.round(Math.max(...of.map((s) => s.busy))),
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.machine.localeCompare(b.machine));
}

const ticks = () => cpus().reduce((sum, { times }) => ({ idle: sum.idle + times.idle, all: sum.all + times.user + times.nice + times.sys + times.irq + times.idle }), { idle: 0, all: 0 });

/** Sample this host's CPU into `dir` until the returned function is called. */
export function sampleHost(dir: string, everyS = 60): () => void {
  mkdirSync(dir, { recursive: true });
  let last = ticks();
  const timer = setInterval(() => {
    const now = ticks();
    const all = now.all - last.all;
    const sample: LoadSample = { at: new Date().toISOString(), kind: "cpu", machine: hostname(), units: cpus().length, busy: all <= 0 ? 0 : Math.round(100 * (1 - (now.idle - last.idle) / all)), seconds: everyS };
    last = now;
    appendFileSync(join(dir, `${hostname()}.jsonl`), `${JSON.stringify(sample)}\n`);
  }, everyS * 1000);
  return () => clearInterval(timer);
}
