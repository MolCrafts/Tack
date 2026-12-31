/**
 * How busy the machines are, from samples that whoever can see a machine
 * appends: files `*.jsonl` in one directory (`~/.tack/spur/load`), one
 * sample per line:
 *
 *   {"at":"2026-12-25T08:00:00Z","kind":"cpu","machine":"testbox","units":751,"busy":37,"seconds":60}
 *
 * `busy` is a percentage of all `units` (threads of a machine, or the GPU of
 * one job) over the `seconds` the sample stands for. A GPU counts as in use
 * while something samples it. `tack spur report --every` adds this host's
 * CPU itself.
 */
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync } from "node:fs";
import { cpus, hostname } from "node:os";
import { join } from "node:path";
import { resolveTackHome } from "@tack/devkit";
import { round, sum } from "./stats.js";

export interface LoadSample {
  at: string;
  kind: "cpu" | "gpu";
  machine: string;
  units: number;
  busy: number;
  seconds: number;
}

export type MachineLoad = ReturnType<typeof machineLoad>[number];

export const loadDirectory = (): string => join(resolveTackHome(), "spur", "load");

/** The lines of a file others append to: one that is being written, or was cut off, does not count. */
export function readLines<T>(path: string): T[] {
  return readFileSync(path, "utf8").split("\n").flatMap((line) => {
    try {
      return [JSON.parse(line) as T];
    } catch {
      return [];
    }
  });
}

export function readLoad(dir: string): LoadSample[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .flatMap((name) => readLines<LoadSample>(join(dir, name)))
    .filter((s) => (s?.kind === "cpu" || s?.kind === "gpu") && s.machine && s.units * s.seconds > 0 && Number.isFinite(Date.parse(s.at) + s.busy));
}

/** Per machine, over [from, to] in milliseconds. */
export function machineLoad(samples: readonly LoadSample[], from: number, to: number) {
  const inside = samples.filter((s) => Date.parse(s.at) >= from && Date.parse(s.at) <= to);
  return [...Map.groupBy(inside, (s) => `${s.kind} ${s.machine}`).values()]
    .map((of) => {
      const { kind, machine } = of[0]!;
      const covered = sum(of, (s) => s.seconds * s.units);
      return {
        kind,
        machine,
        /** Threads of the machine, or GPUs in use at the same time on average. */
        units: kind === "cpu" ? of.at(-1)!.units : round(covered / ((to - from) / 1000)),
        /** Percent, over the time that was sampled. */
        busy: Math.round(sum(of, (s) => s.busy * s.seconds * s.units) / covered),
        peak: Math.round(Math.max(...of.map((s) => s.busy))),
      };
    })
    .sort((a, b) => a.kind.localeCompare(b.kind) || a.machine.localeCompare(b.machine));
}

const ticks = () => cpus().reduce((all, { times }) => ({ idle: all.idle + times.idle, all: all.all + times.user + times.nice + times.sys + times.irq + times.idle }), { idle: 0, all: 0 });

/** Seconds between two samples of this host. */
const EVERY = 60;

/** Sample this host's CPU into `dir` until the returned function is called. */
export function sampleHost(dir: string): () => void {
  mkdirSync(dir, { recursive: true });
  let last = ticks();
  const timer = setInterval(() => {
    const now = ticks();
    const sample: LoadSample = { at: new Date().toISOString(), kind: "cpu", machine: hostname(), units: cpus().length, busy: Math.round(100 * (1 - (now.idle - last.idle) / (now.all - last.all))), seconds: EVERY };
    last = now;
    appendFileSync(join(dir, `${hostname()}.jsonl`), `${JSON.stringify(sample)}\n`);
  }, EVERY * 1000);
  return () => clearInterval(timer);
}
