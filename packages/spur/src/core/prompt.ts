/**
 * What every worker's prompt says besides its task: who it is, where the
 * rules end and its step begins, read-only and worktree steps as instructions (no provider owns a worktree, so the worker makes one
 * with git, where its step says), then the Judicious engineering discipline from @tack/devkit.
 */
import { judiciousGuidance } from "@tack/devkit";

const WORKTREE_NOTE =
  "\n\nISOLATION: do this work in the git worktree and on the branch the task names, never in the main checkout. " +
  "Edit, build, test and commit only there, and name the worktree path and branch in your answer. Do not merge it into another branch, push or remove it; Tack does that in a later step.";

const READ_ONLY_NOTE = "READ-ONLY: inspect only. Do not edit, create or delete files, and do not commit.\n\n";

export const JUDICIOUS_NOTE = `\n\n${judiciousGuidance("Use reuse before you add code, critique when you review or design, and polish on a change before you report it done; distill, consolidate, harden or perf when the step is that kind of work. A read-only step reports what they find instead of editing.")}`;

/** Between the rules of the run and the one step of this worker. */
export const STEP = "\n\n## YOUR STEP\n\n";

/** Without it a worker takes the rules of the run for its task: it loads the skill that starts runs, and picks an item for itself. */
const WORKER_NOTE =
  'You are one worker of a Spur run that is under way. First come the rules of the run, then, under "YOUR STEP", the one step you do. Do that step, give the answer it asks for, and end. ' +
  "Never choose, begin or continue another item, and start no run: Spur gives each step to a worker of its own. The skills spur and rein and the tool spur_run are for whoever steers runs: do not use them. " +
  "When the conversation is summarized, copy YOUR STEP and the form of the answer into the summary word for word.\n\n";

export const workerPrompt = ({ prompt, readOnly, worktree }: { prompt: string; readOnly?: boolean; worktree?: boolean }): string =>
  `${prompt.includes(STEP) ? WORKER_NOTE : ""}${readOnly ? READ_ONLY_NOTE : ""}${prompt}${worktree ? WORKTREE_NOTE : ""}${JUDICIOUS_NOTE}`;
