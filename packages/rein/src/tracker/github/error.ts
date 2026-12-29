/** A GitHub API answer that is not a success, saying whether to try again. */
export class GitHubError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** GitHub asked to slow down: the same request works later (read by `isTransient`). */
    readonly rateLimited = false,
  ) {
    super(message);
  }
}

/** GitHub answers its rate limits with 403 as well as 429; the headers, or the message of a secondary limit, tell them from a refusal. */
function isRateLimit(response: Response, text: string): boolean {
  if (response.status === 429) return true;
  return response.status === 403 && (response.headers.get("x-ratelimit-remaining") === "0" || response.headers.has("retry-after") || /rate limit|abuse detection/i.test(text));
}

/** The error for a response, whose body was read as `text`. */
export function githubError(what: string, response: Response, text: string): GitHubError {
  return new GitHubError(response.status, `${what}: ${response.status} ${text.slice(0, 300)}`.trimEnd(), isRateLimit(response, text));
}
