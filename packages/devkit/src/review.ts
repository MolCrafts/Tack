/** A single-use PR review. No coding, push, label, merge or approval operation
 * exists on this service. The reviewer resolves the PR and its diff itself. */
export const REVIEW_SERVICE = "tackReviewOnly";
export interface ReviewRequest {
  repo: string;
  number: number;
  headSha: string;
  evidence: string;
}
export interface Finding {
  path: string;
  line: number;
  message: string;
  severity: "blocking" | "suggestion";
}
export interface Feedback extends ReviewRequest {
  reviewId: string;
  /** Bot login confirmed by the GitHub review receipt. */
  author: string;
  url: string;
  verdict: "clean" | "changes_requested" | "needs_human";
  summary: string;
  findings: Finding[];
}
export interface Reviewer {
  review(request: ReviewRequest, signal: AbortSignal): Promise<Feedback>;
}
