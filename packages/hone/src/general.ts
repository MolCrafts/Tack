/**
 * What keeps a gain from being one for the test only. A test shows what its inputs show: work left out because the test systems
 * happen to be symmetric, uniform or of one size looks right there. So an agent that did not write the change reads
 * it before it is timed, asks what is no longer computed and why, and tries to break the reason on small inputs.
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

/** The systems that became slower, each with what it lost: none may pay for another. */
export const slower = (now: readonly SystemScore[], before: readonly SystemScore[]): string[] =>
  before.flatMap((old) => now.filter(({ name, ratio }) => name === old.name && ratio < old.ratio * (1 - NOISE)).map(({ name, ratio }) => `${name} became ${((1 - ratio / old.ratio) * 100).toFixed(1)}% slower`));

const text = (description: string) => ({ type: "string", description });
export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["saved", "tried", "findings"],
  properties: {
    saved: text("the work the change no longer does, and for each piece the assumption that allows it and the line that checks the assumption"),
    tried: text("the inputs you tried to break it with, and the numbers"),
    findings: { type: "array", items: { type: "string" }, description: "empty if it is right and general; else each fault: file and line, what the code does, and the input or device where it goes wrong or gains nothing" },
  },
};

export function reviewPrompt({ goal, from, commit, scope, notes }: { goal: string; from: string; commit: string; scope: string; notes: string }): string {
  return [
    `YOU REVIEW a change that another agent made to be faster, before it is timed. GOAL: ${goal}`,
    `The version is checked out here; the change is: git diff ${from} ${commit}. Trust no claim in comments, commit messages or tests.`,
    "1. SAVED: find every piece of work the change no longer does, does less often, or does for a part only. For each: on what assumption is it right, and where does the code check that for the input at hand, also after the input changes in a run?\n" +
      "2. BREAK IT: for each assumption make the smallest input that violates it and compare with the version before. Skipped by symmetry: displace one atom of a symmetric system. Equal molecules: change one. Uniform density: leave a void. Also a skewed or thin box, one atom type missing, atoms that cross the boundary, a change between two runs, where they apply. Compare every output: forces, energy and virial.\n" +
      "3. RULES: hold each new condition, constant and early exit against the rules below.",
    `RULES:\n${RULES.map((rule) => `- ${rule}`).join("\n")}`,
    `What its author says of the scope: ${scope}`,
    "Take minutes, not hours: small inputs, no timing, no long runs; read first and run only what the code leaves open. You may write tests here, this checkout is thrown away. Commit and push nothing.",
    ...(notes ? [`HOW TO BUILD AND TEST: ${notes}`] : []),
    "A narrower scope is no fault if the code checks it and the other inputs keep what they had. Report only what a run or the code shows, not style.",
  ].join("\n\n");
}

export const reviewText = ({ saved, tried }: Review): string => `Saved: ${saved}\nTried: ${tried}`;
