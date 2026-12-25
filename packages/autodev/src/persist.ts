import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { BoardStore, RunView } from "./runs.js";

/** `$TACK_HOME/autodev/board.json`: the autodev board, kept across tack web restarts. */
export function boardPath(env: NodeJS.ProcessEnv = process.env): string {
  return join(env.TACK_HOME ?? join(homedir(), ".tack"), "autodev", "board.json");
}

/** `$TACK_HOME/autodev/journals/<run>.jsonl`: what each run finished, for whoever carries it on. */
export function journalDirectory(env: NodeJS.ProcessEnv = process.env): string {
  return join(dirname(boardPath(env)), "journals");
}

export function fileBoardStore(path: string = boardPath()): BoardStore {
  return {
    load(): RunView[] {
      try {
        const data = JSON.parse(readFileSync(path, "utf8")) as { runs?: unknown };
        return Array.isArray(data.runs) ? data.runs.filter((run): run is RunView => typeof run === "object" && run !== null && typeof (run as RunView).id === "string") : [];
      } catch {
        return [];
      }
    },
    save(runs: RunView[]): void {
      mkdirSync(dirname(path), { recursive: true });
      const temp = `${path}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify({ version: 1, runs })}\n`);
      renameSync(temp, path);
    },
  };
}
