import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { readState, writeAtomic } from "@tack/lab";
import type { BoardStore, RunView } from "./runs.js";

/** `$TACK_HOME/autodev/board.json`: the autodev board, kept across tack web restarts. */
export function boardPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.TACK_HOME ?? join(homedir(), ".tack"), "autodev", "board.json");
}

/** `$TACK_HOME/autodev/journals/<run>.jsonl`: what each run finished, for whoever carries it on. */
export function journalDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(boardPath(env)), "journals");
}

/** A board that cannot be read is kept beside the new one, never written over. */
export function fileBoardStore(path: string = boardPath(), warn: (message: string) => void = () => undefined): BoardStore {
  const holdsRuns = (data: unknown) => Array.isArray((data as { runs?: unknown } | null)?.runs);
  return {
    load(): RunView[] {
      const { runs = [] } = readState<{ runs: unknown[] }>(path, warn, holdsRuns) ?? {};
      return runs.filter((run): run is RunView => typeof run === "object" && run !== null && typeof (run as RunView).id === "string");
    },
    save: (runs) => writeAtomic(path, `${JSON.stringify({ version: 1, runs })}\n`),
  };
}
