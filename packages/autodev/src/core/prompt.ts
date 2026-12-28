/**
 * What every worker's prompt says besides its task: read-only and worktree
 * steps as instructions (no provider owns a worktree, so the worker makes one
 * with git, where its step says), then the Judicious engineering discipline from @tack/devkit.
 */
import { judiciousGuidance } from "@tack/devkit";

const WORKTREE_NOTE =
  "\n\nISOLATION: do this work in the git worktree and on the branch the task names, never in the main checkout. " +
  "Edit, build, test and commit only there, and name the worktree path and branch in your answer. Do not merge it into another branch, push or remove it; Tack does that in a later step.";

const READ_ONLY_NOTE = "READ-ONLY: inspect only. Do not edit, create or delete files, and do not commit.\n\n";

export const JUDICIOUS_NOTE = `\n\n${judiciousGuidance("Use reuse before you add code, critique when you review or design, and polish on a change before you report it done; distill, consolidate, harden or perf when the step is that kind of work. A read-only step reports what they find instead of editing.")}`;

export const workerPrompt = ({ prompt, readOnly, worktree }: { prompt: string; readOnly?: boolean; worktree?: boolean }): string =>
  `${readOnly ? READ_ONLY_NOTE : ""}${prompt}${worktree ? WORKTREE_NOTE : ""}${JUDICIOUS_NOTE}`;
