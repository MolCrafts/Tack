/**
 * What keeps a gain from being one for the test only. A test shows what its inputs show: work left out because the test systems
 * happen to be symmetric, uniform or of one size looks right there. So an agent that did not write the change reads
 * it once it gained, and asks what is no longer computed and where the code checks that it may be left out.
 */
import type { Review, SystemScore } from "./types.js";

/** Given to those who write a change and to the one who reviews it. */
export const RULES = [
  "Work is left out only where the input itself shows that it is not needed, and the code checks that for every input it gets, as often as it can change. Symmetry, uniform density, equal molecules, neutrality, an orthorhombic box, a fixed order of atoms: none of them is assumed because the test systems have it. Where the check fails, everything is computed.",
  "A condition in the code is a requirement of the method, or a cost it estimates or measures itself. It is never a size, name, composition or setting that happens to fit the test systems.",
  "No branch or constant depends on a device model, driver, library version, host, path, environment variable, or on signs of being timed. A property the device reports, such as its memory or warp width, may enter a formula that fits every device.",
  "A tuned constant is derived, or chosen at run time by a measurement that any input and device gets and whose cost is counted. One that was only found best on the test systems is refused.",
  "Accuracy is not spent: no looser cutoff, tolerance, precision, rebuild or update interval than before, no check or error report removed.",
];

/** A change of speed this small is no change. */
const NOISE = 0.02;

/** What each system gained or lost. */
export const ratios = (now: readonly SystemScore[], before: readonly SystemScore[]): { name: string; change: number }[] =>
  before.flatMap((old) => now.filter(({ name }) => name === old.name).map(({ name, ratio }) => ({ name, change: ratio / old.ratio })));

/** The systems that became slower, each with what it lost: none may pay for another. */
export const slower = (now: readonly SystemScore[], before: readonly SystemScore[]): string[] =>
  ratios(now, before).flatMap(({ name, change }) => (change < 1 - NOISE ? [`${name} became ${((1 - change) * 100).toFixed(1)}% slower`] : []));

/**
 * Whether the next round begins at `now` and not at `before`: no system is slower, and the mean gain is positive.
 * The systems are sizes of one workload that run the same code, so one version has to serve them all. The mean only
 * picks that version; what a run gained is told for each system.
 */
export const better = (now: readonly SystemScore[], before: readonly SystemScore[]): boolean =>
  slower(now, before).length === 0 && ratios(now, before).reduce((sum, { change }) => sum + Math.log(change), 0) > 0;

/** Each system by itself: there is no score over them. */
export const speeds = (systems: readonly SystemScore[]): string => systems.map(({ name, ratio }) => `${name} ${ratio.toFixed(3)}x`).join(", ");

const text = (description: string) => ({ type: "string", description });
export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["saved", "tried", "findings"],
  properties: {
    saved: text("the work the change no longer does, and for each piece the assumption that allows it and the line that checks the assumption"),
    tried: text("the inputs for which you followed it through the code, and what happens"),
    findings: { type: "array", items: { type: "string" }, description: "empty if it is right and general; else each fault: file and line, what the code does, and the input or device where it goes wrong or gains nothing" },
  },
};

export function reviewPrompt({ goal, from, commit, scope }: { goal: string; from: string; commit: string; scope: string }): string {
  return [
    `YOU REVIEW a change that another agent made to be faster; the verifier has passed it. GOAL: ${goal}`,
    `The version is checked out here; the change is: git diff ${from} ${commit}. Read it and the code around it. Build, run, time and write nothing: that is done.`,
    "Ask one thing: did it get faster by leaving out work that some input needs? Find what it no longer computes, computes less often or for a part only, on what assumption that is right, and the line that checks it for the input at hand. Half of a symmetric system mirrored onto the rest, for example, is wrong once one atom is displaced.",
    `It may not break these rules:\n${RULES.map((rule) => `- ${rule}`).join("\n")}`,
    `What its author says of the scope: ${scope}`,
    "Report a fault only if a simulation that somebody would really run gives a wrong result with it, or gains nothing where the author claims a gain. No faults of inputs that no one simulates (cells of a few angstrom, atoms on top of each other), no missing tests, no style. Take ten minutes at most.",
  ].join("\n\n");
}

export const reviewText = ({ saved, tried }: Review): string => `Saved: ${saved}\nTried: ${tried}`;
