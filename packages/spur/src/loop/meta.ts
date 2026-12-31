/** What the spur loop is and the phases a run shows. */
export interface WorkflowMeta {
  name: string;
  description: string;
  whenToUse?: string;
  phases?: { title: string; detail?: string }[];
}

export const LOOP: WorkflowMeta = {
  name: "spur",
  description:
    "Autonomous development towards a goal: a census finds what is needed, a lead for each area takes the items on, one worker does each of them, a reviewer checks it, and it is merged or opened as a PR",
  whenToUse: "Unattended development of a code base. Pass target and goal; with a reference implementation, oracle: then accuracy and speed are held to it. Backends default to cpu plus the GPUs of this machine.",
  phases: [
    { title: "Census", detail: "the needs: gaps against the goal and the reference, made into items with what each depends on" },
    { title: "Lead", detail: "one lead per area: takes items on and says how much each needs, answers questions, changes the design where an item is stuck, and says what is merged" },
    { title: "Implement", detail: "one worker does all of an item in one conversation: code, tests, repairs, and research, other backends, speed or documentation where the item needs them" },
    { title: "Review", detail: "one reviewer who wrote none of it: only an acceptance that is not met or something that broke holds the merge up; settled with the worker in at most two rounds" },
    { title: "Deliver", detail: "merge into the target branch and test it there, or a PR; conflicts are settled by the item's worker" },
    { title: "Chief", detail: "only where a run has several areas: looks over the whole, divides the places, and reports" },
    { title: "Finish", detail: "Tack itself: the ledger, and jobs, worktrees, merged branches and builds of ended items" },
  ],
};
