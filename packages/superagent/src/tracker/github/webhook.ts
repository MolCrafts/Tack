/**
 * GitHub webhooks → Triggers. Verifies `X-Hub-Signature-256` (HMAC-SHA256 of
 * the raw body with the webhook secret) before reading anything, and produces
 * the same trigger ids polling does. Delivery dedupe falls out of those ids.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { fromBot, type Trigger } from "../../core/model.js";
import { mentions } from "./tracker.js";

export function verifySignature(secret: string, body: Buffer, header: string | undefined): boolean {
  if (header === undefined || !header.startsWith("sha256=")) return false;
  const expected = Buffer.from(`sha256=${createHmac("sha256", secret).update(body).digest("hex")}`);
  const given = Buffer.from(header);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

/** The fields of GitHub webhook payloads this mapping reads. */
export interface Payload {
  action?: string;
  repository?: { full_name?: string };
  sender?: { login?: string };
  comment?: { id: number; body?: string | null; html_url?: string };
  issue?: { number: number; pull_request?: unknown; html_url?: string; closed_at?: string | null };
  pull_request?: { number: number; merged?: boolean; closed_at?: string | null };
  review?: { id: number; state?: string; body?: string | null; html_url?: string };
  label?: { name?: string };
  check_suite?: { conclusion?: string | null; head_sha: string; pull_requests?: { number: number }[] };
}

export interface WebhookOptions {
  trigger: string;
  label: string;
  botLogin: string;
  repos: readonly string[];
}

/** Map one delivery to zero or more triggers. Pure; exported for tests. */
export function toTriggers(event: string, payload: Payload, options: WebhookOptions, now = Date.now()): Trigger[] {
  const repo: string | undefined = payload.repository?.full_name;
  if (repo === undefined || !options.repos.includes(repo)) return [];
  const actor: string = payload.sender?.login ?? "";
  if (actor.toLowerCase() === options.botLogin.toLowerCase()) return [];
  if (fromBot(payload.comment?.body) || fromBot(payload.review?.body)) return [];
  const base = { source: "webhook" as const, repo, actor, receivedAt: now };
  const { comment, issue, pull_request: pr, review, check_suite: suite } = payload;
  switch (event) {
    case "issue_comment": {
      if (payload.action !== "created" || comment === undefined || issue === undefined || !mentions(comment.body, options.trigger)) return [];
      return [{ ...base, id: `comment:${comment.id}`, kind: "mention", number: issue.number, isPr: issue.pull_request !== undefined, body: comment.body ?? "", ...(comment.html_url !== undefined && { url: comment.html_url }), commentId: comment.id, commentType: "issue" }];
    }
    case "pull_request_review_comment": {
      if (payload.action !== "created" || comment === undefined || pr === undefined) return [];
      const addressed = mentions(comment.body, options.trigger);
      // Unaddressed review comments matter only on the bot's own pull requests; the engine drops the rest.
      return [{ ...base, id: `review-comment:${comment.id}`, kind: addressed ? "mention" : "review", number: pr.number, isPr: true, body: comment.body ?? "", ...(comment.html_url !== undefined && { url: comment.html_url }), commentId: comment.id, commentType: "review" }];
    }
    case "pull_request_review": {
      if (payload.action !== "submitted" || review === undefined || pr === undefined || !(review.state === "changes_requested" || (review.state === "commented" && review.body))) return [];
      return [{ ...base, id: `review:${review.id}`, kind: "review", number: pr.number, isPr: true, body: review.body ?? "", ...(review.html_url !== undefined && { url: review.html_url }) }];
    }
    case "issues": {
      if (issue === undefined) return [];
      if (payload.action === "labeled" && options.label !== "" && payload.label?.name === options.label) {
        // The delivery does not name the label's event; the engine asks for it (its id is what polling reports).
        return [{ ...base, id: `labeled:${issue.number}`, kind: "labeled", number: issue.number, isPr: false, ...(issue.html_url !== undefined && { url: issue.html_url }) }];
      }
      if (payload.action === "closed") return [{ ...base, id: `closed:${issue.number}:${issue.closed_at}`, kind: "closed", number: issue.number, isPr: false }];
      return [];
    }
    case "pull_request": {
      if (payload.action !== "closed" || pr === undefined) return [];
      return [{ ...base, id: `${pr.merged ? "merged" : "closed"}:${pr.number}:${pr.closed_at}`, kind: pr.merged ? "merged" : "closed", number: pr.number, isPr: true }];
    }
    case "check_suite": {
      if (payload.action !== "completed" || suite === undefined) return [];
      const failed = ["failure", "timed_out", "cancelled", "action_required", "startup_failure"].includes(suite.conclusion ?? "");
      return (suite.pull_requests ?? []).map((p) => ({
        ...base,
        actor: "",
        id: `checks:${p.number}:${suite.head_sha}:${failed ? "failure" : "success"}`,
        kind: failed ? ("checks_failed" as const) : ("checks_passed" as const),
        number: p.number,
        isPr: true,
        sha: suite.head_sha,
      }));
    }
    default:
      return [];
  }
}

async function readBody(req: IncomingMessage, limit = 5 * 1024 * 1024): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const chunk of req) {
    size += (chunk as Buffer).length;
    if (size > limit) throw Object.assign(new Error("payload too large"), { status: 413 });
    chunks.push(chunk as Buffer);
  }
  return Buffer.concat(chunks);
}

/** A node:http handler for DSH's web server. Answers before intake finishes. */
export function webhookHandler(deps: {
  secret: () => Promise<string | undefined>;
  options: () => WebhookOptions;
  intake: (triggers: Trigger[]) => void;
  log: (message: string) => void;
}): (req: IncomingMessage, res: ServerResponse) => Promise<void> {
  return async (req, res) => {
    const reply = (status: number, text: string): void => {
      res.writeHead(status, { "Content-Type": "text/plain" });
      res.end(text);
    };
    try {
      if (req.method !== "POST") return reply(405, "POST only");
      const secret = await deps.secret();
      if (!secret) return reply(503, "webhook secret not configured");
      const body = await readBody(req);
      const signature = req.headers["x-hub-signature-256"];
      if (!verifySignature(secret, body, Array.isArray(signature) ? signature[0] : signature)) return reply(401, "bad signature");
      const event = String(req.headers["x-github-event"] ?? "");
      if (event === "ping") return reply(200, "pong");
      const triggers = toTriggers(event, JSON.parse(body.toString("utf8")) as Payload, deps.options());
      reply(202, `accepted ${triggers.length}`);
      if (triggers.length > 0) deps.intake(triggers);
    } catch (error) {
      deps.log(`webhook: ${String(error)}`);
      const status = (error as { status?: number }).status ?? 400;
      if (!res.headersSent) reply(status, "bad request");
    }
  };
}
