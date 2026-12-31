import { dirname, join } from "node:path";
import { resolveTackHome } from "@tack/devkit";
import { readState, writeAtomic } from "@tack/lab";
import type { BoardStore, RunView } from "./runs.js";

/** `$TACK_HOME/spur/board.json`: the spur board, kept across tack web restarts. */
export const boardPath = (): string => join(resolveTackHome(process.env), "spur", "board.json");

/** `$TACK_HOME/spur/journals/<run>.jsonl`: what each run finished, for whoever carries it on. */
export const journalDirectory = (): string => join(dirname(boardPath()), "journals");

/** A board that cannot be read is kept beside the new one, never written over. */
export const fileBoardStore = (path: string = boardPath(), warn: (message: string) => void = () => undefined): BoardStore => ({
  load: () => readState<{ runs: RunView[] }>(path, warn, (data) => Array.isArray((data as { runs?: unknown } | null)?.runs))?.runs ?? [],
  save: (runs) => writeAtomic(path, `${JSON.stringify({ version: 1, runs })}\n`),
});
