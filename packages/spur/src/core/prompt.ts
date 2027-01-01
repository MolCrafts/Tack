/**
 * What every agent's prompt says besides its rules and its step: that it is
 * one agent of a run, and what a read-only or a worktree step may touch.
 */
const WORKTREE_NOTE = "\n\nWork only in the worktree and on the branch named above, never in the main checkout.";

const READ_ONLY_NOTE = "READ-ONLY: change no file and commit nothing.\n\n";

/** Between the rules of the run and the one step of this worker. */
export const STEP = "\n\n## YOUR STEP\n\n";

/** Without it an agent takes the rules of the run for its task: it loads the skill that starts runs, and picks an item for itself. */
const WORKER_NOTE =
  "You are one agent of a Spur run. Do YOUR STEP below and nothing else, and answer in its form. Take no other item, start no run, and leave the skills spur and rein and the tool spur_run alone. A summary of the conversation keeps YOUR STEP word for word.\n\n";

export interface RoleAdditions {
  prompt?: string;
  skills?: readonly string[];
}

export function workerPrompt(
  { prompt, readOnly, worktree }: { prompt: string; readOnly?: boolean; worktree?: boolean },
  role?: RoleAdditions,
): string {
  const extraPrompt = role?.prompt?.trim();
  const extraSkills = role?.skills?.filter(Boolean) ?? [];
  const roleBlock =
    (extraPrompt ? `\n\n## ROLE INSTRUCTIONS\n\n${extraPrompt}` : "") +
    (extraSkills.length > 0 ? `\n\n## ROLE SKILLS\n\nLoad and follow these skills when relevant: ${extraSkills.join(", ")}.` : "");
  return `${prompt.includes(STEP) ? WORKER_NOTE : ""}${readOnly ? READ_ONLY_NOTE : ""}${prompt}${roleBlock}${worktree ? WORKTREE_NOTE : ""}`;
}
