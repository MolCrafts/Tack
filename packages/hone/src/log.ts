/** What the agents of a run said while they worked, and what became of it: `log.jsonl` in the run's records, for the panel. */
import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";

export interface LogLine {
  at: string;
  /** The name of the agent, as in its worktree. */
  agent: string;
  text: string;
}

const NAME = "log.jsonl";

export const addLog = (records: string, agent: string, text: string): void =>
  appendFileSync(join(records, NAME), `${JSON.stringify({ at: new Date().toISOString(), agent, text } satisfies LogLine)}\n`);

/** The last lines, newest first. A line that was cut off with Tack is left out. */
export function readLog(records: string, most = 200): LogLine[] {
  let text: string;
  try {
    text = readFileSync(join(records, NAME), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw error;
  }
  return text
    .split("\n")
    .filter((line) => line.endsWith("}"))
    .slice(-most)
    .toReversed()
    .map((line) => JSON.parse(line) as LogLine);
}
