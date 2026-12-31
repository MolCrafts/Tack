/**
 * What a repository asks the bot to watch, in the YAML front matter of its
 * WORKFLOW.md on the default branch:
 *
 *   watch:
 *     issues: true           # answer each new issue once, in a comment
 *     pull_requests: true    # review each pull request's new commits
 *
 * Everything else in the file is ignored.
 */
import { parse as parseYaml } from "yaml";

export interface Watch {
  issues: boolean;
  pullRequests: boolean;
}

export const NO_WATCH: Watch = { issues: false, pullRequests: false };

export function parseWatch(source: string | undefined): Watch {
  const front = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source ?? "")?.[1];
  const isMap = (value: unknown): value is Record<string, unknown> => typeof value === "object" && value !== null && !Array.isArray(value);
  const parsed: unknown = front === undefined ? null : parseYaml(front);
  if (parsed === null) return NO_WATCH;
  if (!isMap(parsed)) throw new Error("WORKFLOW.md front matter must be a map");
  const watch = parsed.watch ?? {};
  if (!isMap(watch)) throw new Error("WORKFLOW.md watch must be a map");
  for (const key of ["issues", "pull_requests"]) if (watch[key] !== undefined && typeof watch[key] !== "boolean") throw new Error(`WORKFLOW.md watch.${key} must be true or false`);
  return { issues: watch.issues === true, pullRequests: watch.pull_requests === true };
}
