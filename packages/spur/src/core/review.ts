/**
 * The review of a verified commit, before it is delivered: Rein reads it
 * here, on this machine, and Spur changes it until nothing blocks it.
 */
export interface Finding {
  path: string;
  line: number;
  message: string;
  severity: "blocking" | "suggestion";
}
export interface Review {
  head_sha: string;
  verdict: "clean" | "changes_requested" | "needs_human";
  summary: string;
  findings: Finding[];
}

/** Rounds of review that change the commit. */
export const REVIEW_ROUNDS = 3;

export const REVIEW_SCHEMA = {
  type: "object",
  additionalProperties: false,
  required: ["head_sha", "verdict", "summary", "findings"],
  properties: {
    head_sha: { type: "string", description: "the full id of the commit read" },
    verdict: { type: "string", enum: ["clean", "changes_requested", "needs_human"], description: "clean: nothing blocks it, suggestions may be left; changes_requested: a blocking finding; needs_human: only a person can decide, the summary says what" },
    summary: { type: "string" },
    findings: {
      type: "array",
      items: {
        type: "object",
        additionalProperties: false,
        required: ["path", "line", "message", "severity"],
        properties: { path: { type: "string" }, line: { type: "integer" }, message: { type: "string", description: "the problem, its evidence and what is expected instead" }, severity: { type: "string", enum: ["blocking", "suggestion"] } },
      },
    },
  },
};

export function reviewPrompt({ checkout, base, head, goal, diff, earlier }: { checkout: string; base: string; head: string; goal: string; diff: string; earlier: readonly Review[] }): string {
  return [
    `REVIEW commit ${head} of the repository ${checkout}, compared with ${base}. It is not checked out there: read it with git show, git diff and git grep, and leave the checkout as it is. An independent evaluator has built, tested and measured it; look for what that cannot show: wrong results on other inputs, limits, error paths, a shortcut that only suits the measured cases, broken compatibility, code in the wrong place or written twice.`,
    `GOAL: ${goal}`,
    ...(earlier.length > 0 ? [`EARLIER REVIEWS, whose findings are said to be fixed: ${JSON.stringify(earlier)}`] : []),
    `THE CHANGE:\n${diff}`,
  ].join("\n\n");
}

/** Whether a review is of this commit, and its verdict and findings agree. */
export const accept = (head: string, { head_sha, verdict, findings }: Review): boolean =>
  head_sha === head && (verdict === "clean" ? !findings.some((f) => f.severity === "blocking") : verdict === "needs_human" || findings.length > 0);

/** `ask` has a commit reviewed; `revise` answers with the verified commit that follows a review, or without one when it found none. */
export async function reviewLoop(
  first: string,
  ask: (head: string, earlier: readonly Review[]) => Promise<Review>,
  revise: (review: Review, round: number) => Promise<string | undefined>,
): Promise<{ clean: boolean; reason?: string; reviews: Review[] }> {
  const reviews: Review[] = [];
  let head = first;
  for (let round = 1; ; round++) {
    const review = await ask(head, reviews);
    if (!accept(head, review)) return { clean: false, reason: `The review does not hold for ${head}`, reviews };
    reviews.push(review);
    if (review.verdict === "clean") return { clean: true, reviews };
    if (review.verdict === "needs_human") return { clean: false, reason: review.summary, reviews };
    if (round > REVIEW_ROUNDS) return { clean: false, reason: `Still not clean after ${REVIEW_ROUNDS} rounds of review`, reviews };
    const next = await revise(review, round);
    if (next === undefined || next === head) return { clean: false, reason: "No verified change answers the review", reviews };
    head = next;
  }
}
