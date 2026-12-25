/**
 * `tack autodev slot -- <command>`: a counting lock for this host. Agents
 * are cheap and many; compilers and test suites are not, and fifty builds at
 * once finish later than fifty builds four at a time. Each slot is a file
 * held by flock(1) for as long as the command runs (`-o`: a compiler cache
 * server the build leaves behind does not keep it). Every use
 * is one line in the log: how long it waited and how long it ran, which is
 * what `tack autodev stats` reads.
 */
import { spawn } from "node:child_process";
import { appendFileSync, mkdirSync, readFileSync } from "node:fs";
import { availableParallelism, constants, homedir } from "node:os";
import { join, resolve } from "node:path";
import type { CommandContext } from "@tack/devkit";

/** flock's exit code for "taken", chosen so that no build tool returns it. */
const TAKEN = 217;
const POLL_MS = 1500;

export interface SlotUse {
  /** When the slot was taken. */
  at: string;
  waitedS: number;
  ranS: number;
  exit: number;
  cwd: string;
  command: string;
}

export const slotDirectory = (dir?: string): string => (dir === undefined ? join(process.env.TACK_HOME ?? join(homedir(), ".tack"), "autodev", "slots") : resolve(dir));

export function readSlotLog(dir: string): SlotUse[] {
  let text;
  try {
    text = readFileSync(join(dir, "log.jsonl"), "utf8");
  } catch {
    return [];
  }
  return text.split("\n").flatMap((line) => {
    try {
      return line === "" ? [] : [JSON.parse(line) as SlotUse];
    } catch {
      return [];
    }
  });
}

function parse(argv: readonly string[]): { slots: number; dir?: string; command: string[] } | string {
  const split = argv.indexOf("--");
  if (split === -1 || split === argv.length - 1) return "slot needs a command after --";
  const options = argv.slice(0, split);
  let slots = Math.max(1, Math.floor(availableParallelism() / 16));
  let dir: string | undefined;
  for (let i = 0; i < options.length; i += 2) {
    const value = options[i + 1];
    if (value === undefined) return `${options[i]} needs a value`;
    if (options[i] === "--dir") dir = value;
    else if (options[i] === "--slots") {
      slots = Number(value);
      if (!Number.isInteger(slots) || slots < 1) return "--slots must be a positive whole number";
    } else return `unknown option ${options[i]}`;
  }
  return { slots, ...(dir !== undefined && { dir }), command: argv.slice(split + 1) };
}

/** Try one slot: the command's exit code, or undefined when the slot is taken. */
function attempt(lock: string, command: readonly string[]): Promise<number | undefined> {
  return new Promise((done, fail) => {
    const child = spawn("flock", ["-n", "-o", "-E", String(TAKEN), lock, ...command], { stdio: "inherit" });
    const forward = (signal: NodeJS.Signals) => child.kill(signal);
    process.on("SIGINT", forward).on("SIGTERM", forward);
    const settle = () => process.off("SIGINT", forward).off("SIGTERM", forward);
    child.on("error", (error) => {
      settle();
      fail(error);
    });
    child.on("close", (code, signal) => {
      settle();
      done(code === TAKEN ? undefined : (code ?? 128 + constants.signals[signal ?? "SIGTERM"]));
    });
  });
}

export async function withSlot(argv: readonly string[], ctx: Pick<CommandContext, "err">): Promise<number> {
  const request = parse(argv);
  if (typeof request === "string") {
    ctx.err(`tack autodev slot: ${request}\n`);
    return 2;
  }
  const dir = slotDirectory(request.dir);
  mkdirSync(dir, { recursive: true });
  const asked = Date.now();
  for (let told = false; ; ) {
    for (let n = 1; n <= request.slots; n += 1) {
      const taken = Date.now();
      const exit = await attempt(join(dir, `slot-${n}`), request.command);
      if (exit === undefined) continue;
      const use: SlotUse = { at: new Date(taken).toISOString(), waitedS: Math.round((taken - asked) / 1000), ranS: Math.round((Date.now() - taken) / 1000), exit, cwd: process.cwd(), command: request.command.join(" ").slice(0, 300) };
      appendFileSync(join(dir, "log.jsonl"), `${JSON.stringify(use)}\n`);
      return exit;
    }
    if (!told) ctx.err(`tack autodev slot: all ${request.slots} slots are taken, waiting\n`);
    told = true;
    await new Promise((next) => setTimeout(next, POLL_MS));
  }
}
