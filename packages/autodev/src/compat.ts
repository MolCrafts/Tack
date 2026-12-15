/**
 * Option compatibility for saved scripts. DSH's engine accepts the
 * `agent()` options `label`, `phase`, `schema`, `provider` and `model`, and
 * rejects every other key loudly. Claude Code workflow scripts also pass
 * `isolation: 'worktree'`, `effort` and `agentType`; Grok loops pass
 * `capability_mode`, `isolation_worktree` and `output_schema`. The prelude
 * below wraps `agent` inside the script so those scripts run unchanged:
 * the schema keys map onto `schema`, and isolation and read-only modes
 * become instructions in the worker's prompt (no provider here owns a
 * worktree, so the worker makes one with git). Every prompt then ends with
 * the Judicious engineering discipline from @tack/devkit.
 */
import { judiciousGuidance } from "@tack/devkit";

export const WORKTREE_NOTE =
  "\n\nISOLATION: do this work in a git worktree of your own, never in the main checkout. Create it with " +
  "`git worktree add -b <branch> <repo>/../.tack-worktrees/<branch-slug>` from the current HEAD (pick a branch named after this task), " +
  "edit, build, test and commit only there, and name the worktree path and branch in your answer. Do not merge, push or remove it; the workflow does that in a later step.";

export const READ_ONLY_NOTE = "READ-ONLY: inspect only. Do not edit, create or delete files, and do not commit.\n\n";

export const JUDICIOUS_NOTE = `\n\n${judiciousGuidance("Use reuse before you add code, critique when you review or design, and polish on a change before you report it done; distill, consolidate, harden or perf when the step is that kind of work. A read-only step reports what they find instead of editing.")}`;

/**
 * Script prelude, kept on one line so the body's line numbers in an error
 * move by one. It shadows the `agent` global inside the script's async
 * wrapper and calls the engine's own hook.
 */
export const PRELUDE = `const agent = ((base) => (prompt, opts) => { if (opts === undefined || opts === null || typeof opts !== "object") return base(String(prompt) + ${JSON.stringify(JUDICIOUS_NOTE)}, opts); const { isolation, isolation_worktree, effort, agentType, subagent_type, capability_mode, output_schema, ...rest } = opts; let text = String(prompt); if (capability_mode === "read-only") text = ${JSON.stringify(READ_ONLY_NOTE)} + text; if (isolation === "worktree" || isolation_worktree === true) text += ${JSON.stringify(WORKTREE_NOTE)}; if (output_schema !== undefined && rest.schema === undefined) rest.schema = output_schema; return base(text + ${JSON.stringify(JUDICIOUS_NOTE)}, rest); })(globalThis.agent);\n`;

/** The body DSH runs for the loop. */
export function compatScript(body: string): string {
  return PRELUDE + body;
}
