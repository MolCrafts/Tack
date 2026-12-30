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
    "Autonomous development against a reference: find capability, backend and speed gaps, understand and optimize the algorithm, implement it on CPU, CUDA and other backends, gate on accuracy and speed, have Rein review it, merge or open a PR, clean up",
  whenToUse: "Unattended development of a code base that has a reference implementation (Atomiverse vs PySCF, CP2K, LAMMPS, MetalWalls...). Pass target, goal and oracle; backends default to cpu plus whatever GPU toolchain the machine has.",
  phases: [
    { title: "Bootstrap", detail: "branch, ledger, backends this machine can build and run" },
    { title: "Census", detail: "capability, backend and speed gaps vs the oracle, plus feedback, grouped by cause and ranked" },
    { title: "Lead", detail: "one lead per area: gives out the work, checks the plans, answers what workers ask, reads the reports, and says what is merged" },
    { title: "Research", detail: "where the lead asks for a theory: the oracle's algorithm or a better one of our own, its cost, how to make it fast per backend" },
    { title: "Implement", detail: "own worktree: the CPU path first, with its tests and documentation" },
    { title: "Port", detail: "each further backend in the same worktree" },
    { title: "Review", detail: "Rein reads the diff and its documentation: what it can show to be wrong is repaired before the merge, and improvements go to this branch or the ledger" },
    { title: "Simplify", detail: "repair what the review showed, shrink the diff, time every backend" },
    { title: "Optimize", detail: "profile, one change per round, kept only if faster and still exact" },
    { title: "Verify", detail: "once, on the final code: a fresh agent drives the public entry point: tests, accuracy, evidence, documented examples, negative control, timings; repaired and checked again as often as the item's rounds allow" },
    { title: "Decide", detail: "the chief of staff settles what it cannot by itself: a choice, the same obstacle twice, a review it could not satisfy, unproven or irreversible work" },
    { title: "Deliver", detail: "merge into the target branch and test it there, or a PR; conflicts are settled in the item's worktree" },
    { title: "Chief", detail: "the chief of staff looks over the whole run: what holds it up, how the places are divided, one durable fix for what recurs, and a report" },
    { title: "Finish", detail: "Tack itself: jobs, worktrees, merged branches and builds of ended items" },
    { title: "Ledger", detail: "done / blocked / pending, with numbers" },
  ],
};
