import type { Feedback, Reviewer } from "@tack/devkit";
import type { Pull } from "./github.js";

/** Each authenticated review can drive one change to its precise head only. */
export function accept(pull: Pull, evidence: string, reply: Feedback, seen: Set<string>): boolean {
  if (
    reply.repo !== pull.repo ||
    reply.number !== pull.number ||
    reply.headSha !== pull.headSha ||
    reply.evidence !== evidence ||
    !/^[a-z0-9-]+\[bot\]$/i.test(reply.author) ||
    !reply.reviewId ||
    seen.has(reply.reviewId)
  )
    return false;
  if (
    !["clean", "changes_requested", "needs_human"].includes(reply.verdict) ||
    !Array.isArray(reply.findings) ||
    (reply.verdict === "clean" && reply.findings.some((f) => f.severity === "blocking")) ||
    (reply.verdict === "changes_requested" && !reply.findings.length)
  )
    return false;
  seen.add(reply.reviewId);
  return true;
}

export async function reviewLoop(
  first: Pull,
  evidence: string,
  reviewer: Reviewer,
  signal: AbortSignal,
  onReview: (result: Feedback) => void,
  revise: (pull: Pull, reply: Feedback, round: number) => Promise<{ pull: Pull; evidence: string } | undefined>,
) {
  const seen = new Set<string>();
  const reviews: Feedback[] = [];
  let pull = first;
  for (let round = 0; round <= 3; round++) {
    signal.throwIfAborted();
    const reply = await reviewer.review(
      { repo: pull.repo, number: pull.number, headSha: pull.headSha, evidence },
      signal,
    );
    signal.throwIfAborted();
    if (!accept(pull, evidence, reply, seen))
      return { status: "needs_human", reason: "Unverified author, duplicate or stale review", pull, reviews };
    reviews.push(reply);
    onReview(reply);
    if (reply.verdict === "clean") return { status: "reviewed", pull, reviews };
    if (reply.verdict === "needs_human" || round === 3) break;
    const next = await revise(pull, reply, round + 1);
    if (
      !next ||
      next.pull.number !== pull.number ||
      next.pull.branch !== pull.branch ||
      next.pull.repo !== pull.repo ||
      next.pull.headSha === pull.headSha ||
      next.evidence === evidence
    )
      break;
    pull = next.pull;
    evidence = next.evidence;
  }
  return { status: "needs_human", reason: "Review requires human follow-up", pull, reviews };
}
