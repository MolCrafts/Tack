/**
 * CI failure context for a worker: the orchestrator reads failed checks from
 * GitHub (workers hold no credentials), keeps each full log inside the
 * checkout's `.git` (never committed) and puts an excerpt in the prompt.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { CiFailure } from "../tracker/types.js";
import { slug } from "../workspace/workspaces.js";

const SIGNAL = /error|fail|timeout|timed out|exception|assert|panic|traceback|segmentation|abort|denied|not found|exit code [1-9]/i;
const NOISE = /fail-on-cache-miss|fail-fast|continue-on-error|##\[(?:end)?group\]|^\s*(?:shell|env):/i;

/** The lines around failure signals plus the tail, at most `max` characters. */
export function excerpt(log: string, max = 6_000): string {
  const lines = log.split(/\r?\n/);
  const keep = new Set<number>();
  const hits = lines.flatMap((line, i) => (SIGNAL.test(line) && !NOISE.test(line) ? [i] : [])).slice(-40);
  for (const i of hits) for (let j = Math.max(0, i - 2); j <= Math.min(lines.length - 1, i + 2); j++) keep.add(j);
  for (let j = Math.max(0, lines.length - 30); j < lines.length; j++) keep.add(j);
  const out: string[] = [];
  let last = -2;
  for (const i of [...keep].sort((a, b) => a - b)) {
    if (i !== last + 1) out.push("…");
    out.push(lines[i] ?? "");
    last = i;
  }
  const text = out.join("\n").trim();
  return text.length > max ? `…${text.slice(-max)}` : text;
}

export interface CiPromptEntry {
  name: string;
  conclusion: string;
  url: string;
  summary: string;
  excerpt: string;
  log_path: string;
}

/** Store full logs under `<checkout>/.git/superagent-ci/` and shape the failures for the prompt. */
export function ciForPrompt(failures: readonly CiFailure[], checkout: string): CiPromptEntry[] {
  const dir = join(checkout, ".git", "superagent-ci");
  return failures.map((f, i) => {
    let logPath = "";
    if (f.log !== undefined) {
      mkdirSync(dir, { recursive: true });
      logPath = join(dir, `${i + 1}-${slug(f.name) || "check"}.log`);
      writeFileSync(logPath, f.log);
    }
    return { name: f.name, conclusion: f.conclusion, url: f.url, summary: f.summary ?? "", excerpt: f.log !== undefined ? excerpt(f.log) : "", log_path: logPath };
  });
}
