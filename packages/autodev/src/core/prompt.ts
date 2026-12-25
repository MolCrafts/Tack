/**
 * What every worker's prompt says besides its task: read-only and worktree
 * steps as instructions (no provider owns a worktree, so the worker makes one
 * with git), then the Judicious engineering discipline from @tack/devkit.
 */
import { judiciousGuidance } from "@tack/devkit";

const WORKTREE_NOTE =
  "\n\nISOLATION: do this work in a git worktree of your own, never in the main checkout. Create it with " +
  "`git worktree add -b <branch> <repo>/../.tack-worktrees/<branch-slug>` from the current HEAD (pick a branch named after this task), " +
  "edit, build, test and commit only there, and name the worktree path and branch in your answer. Do not merge, push or remove it; the workflow does that in a later step.";

const READ_ONLY_NOTE = "READ-ONLY: inspect only. Do not edit, create or delete files, and do not commit.\n\n";

export const JUDICIOUS_NOTE = `\n\n${judiciousGuidance("Use reuse before you add code, critique when you review or design, and polish on a change before you report it done; distill, consolidate, harden or perf when the step is that kind of work. A read-only step reports what they find instead of editing.")}`;

export const workerPrompt = ({ prompt, readOnly, worktree }: { prompt: string; readOnly?: boolean; worktree?: boolean }): string =>
  `${readOnly ? READ_ONLY_NOTE : ""}${prompt}${worktree ? WORKTREE_NOTE : ""}${JUDICIOUS_NOTE}`;
