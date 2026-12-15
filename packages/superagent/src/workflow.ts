/**
 * Per-repository policy in `WORKFLOW.md` (Symphony's format): YAML front
 * matter plus a Liquid prompt body, read from the task's workspace checkout so
 * it follows the branch being worked on. Unknown keys are ignored; unknown
 * template variables fail the attempt (strict rendering).
 *
 * A repository also says here what the bot watches in it, read from its
 * default branch (Tack itself is told nothing per repository):
 *
 *   watch:
 *     issues: true           # answer each new issue once, in a comment
 *     pull_requests: true    # review each pull request's new commits
 *     ci: [master]           # fix CI that fails on these branches, in a pull request
 */
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { Liquid } from "liquidjs";
import { parse as parseYaml } from "yaml";
import type { Driver } from "./core/model.js";

export interface Hooks {
  after_create?: string;
  before_run?: string;
  after_run?: string;
  before_remove?: string;
  timeout_ms: number;
}

/** What a repository asks the bot to watch; nothing unless its WORKFLOW.md says so. */
export interface Watch {
  issues: boolean;
  pullRequests: boolean;
  /** Branches whose CI the bot keeps green. */
  ci: string[];
}

export const NO_WATCH: Watch = { issues: false, pullRequests: false, ci: [] };

export interface Workflow {
  watch: Watch;
  driver?: Driver;
  model?: string;
  maxTurns?: number;
  hooks: Hooks;
  codex: { sandbox?: "workspace-write" | "danger-full-access" | "read-only"; networkAccess: boolean; config?: Record<string, unknown> };
  claude: { model?: string };
  template: string;
  source: "repo" | "default";
}

export const DEFAULT_TEMPLATE = `You are {{ bot }}, a coding agent working on {{ repo }}.

{% if issue.is_pr %}Pull request{% else %}Issue{% endif %} #{{ issue.number }}: {{ issue.title }}
{{ issue.url }}

{{ issue.body }}
{% if issue.comments.size > 0 %}
Recent discussion (oldest first):
{% for c in issue.comments %}- @{{ c.author }}: {{ c.body }}
{% endfor %}{% endif %}
{% if requests.size > 0 %}
What you are asked to do now (oldest first):
{% for r in requests %}- [{{ r.kind }}] @{{ r.actor }}: {{ r.body }}
{% endfor %}{% endif %}
{% if ci.size > 0 %}
CI failed on {{ ci_sha }}. You cannot read GitHub, so the orchestrator fetched the failing checks:
{% for c in ci %}
### {{ c.name }} ({{ c.conclusion }}) {{ c.url }}
{% if c.summary != "" %}{{ c.summary }}
{% endif %}{% if c.excerpt != "" %}Log excerpt:
~~~
{{ c.excerpt }}
~~~
{% endif %}{% if c.log_path != "" %}Full log: {{ c.log_path }}
{% endif %}{% endfor %}
Find the cause in these logs before changing anything. Reproduce it locally when you can. If the failure is flaky or lies outside the repository (the runner, a secret, a service), say so and end with status "waiting" instead of working around it.
{% endif %}
You are in a git checkout of {{ repo }} on branch \`{{ branch }}\` (based on \`{{ base }}\`). This is attempt {{ attempt }}.
{% if note %}Note from the orchestrator: {{ note }}
{% endif %}
Work rules:
- Make the change in this checkout and run the relevant tests. Leave it uncommitted, and do not push or call the GitHub API: the orchestrator commits your change (its message is your title), pushes it, opens or updates the pull request, and posts your summary.
- Keep the change focused on the request. If the request is a question, answer it without changing code.
- If you cannot proceed without a decision from a person, stop and ask.

End your final message with exactly one result block:
<tack-result>{"status": "ready" | "waiting" | "blocked", "summary": "what you did or what you need, in a few sentences", "title": "a commit and pull request title (when status is ready and you changed files)"}</tack-result>
"ready" means the change is made and verified; "waiting" means you asked a person a question; "blocked" means you cannot finish.`;

/** A new issue, answered once in a comment; the checkout is read-only. */
export const REPLY_TEMPLATE = `You are {{ bot }}, answering a new issue on {{ repo }} for its maintainers.

Issue #{{ issue.number }} by @{{ issue.author }}: {{ issue.title }}
{{ issue.url }}

{{ issue.body }}
{% if issue.comments.size > 0 %}
Discussion so far (oldest first):
{% for c in issue.comments %}- @{{ c.author }}: {{ c.body }}
{% endfor %}{% endif %}
You are in a read-only checkout of \`{{ base }}\`. Read the code that the issue is about before you answer.

Write the reply the issue needs, in the issue's language:
- A bug: say where it comes from (file and line) and what a fix would change, or ask for exactly what you need to reproduce it (version, input, log).
- A question: answer it from the code and the documentation.
- A request: say whether the code already does it and what it would take.
Do not promise work, do not change files, and keep it short.

End your message with exactly one result block:
<tack-result>{"status": "ready" | "waiting", "summary": "one sentence on what you answered"}</tack-result>
Use "waiting" when your reply asks the author for something.`;

/** New commits on a pull request, reviewed once per head; the checkout is read-only. */
export const REVIEW_TEMPLATE = `You are {{ bot }}, reviewing a pull request on {{ repo }} for its maintainers.

Pull request #{{ issue.number }} by @{{ issue.author }}: {{ issue.title }}
{{ issue.url }}

{{ issue.body }}
{% if issue.comments.size > 0 %}
Discussion so far (oldest first):
{% for c in issue.comments %}- @{{ c.author }}: {{ c.body }}
{% endfor %}{% endif %}
You are in a read-only checkout of the pull request's head. The change is \`git diff origin/{{ base }}...HEAD\`; read the code around it, and run the relevant tests when you can.

Write the review:
- Findings first, most severe first: bugs, wrong behaviour, missing tests for changed behaviour, security problems. Name each with \`file:line\`, say what goes wrong and when, and what would fix it.
- Then, briefly, anything a maintainer should know before merging.
- No praise, no summary of the diff, no style nits a formatter would catch. If you found nothing that matters, say so in one sentence.
Do not change files.

End your message with exactly one result block:
<tack-result>{"status": "ready", "summary": "one sentence: the verdict", "changes": true | false}</tack-result>
"changes" is true when you listed any finding, however small; false only when you found nothing that matters.`;

type Map = Record<string, unknown>;

function map(value: unknown): Map {
  return value !== null && typeof value === "object" && !Array.isArray(value) ? (value as Map) : {};
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() !== "" ? value : undefined;
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value > 0 ? value : undefined;
}

const SANDBOXES = ["workspace-write", "danger-full-access", "read-only"] as const;

function parseWatch(value: unknown): Watch {
  if (value === undefined || value === null) return NO_WATCH;
  if (typeof value !== "object" || Array.isArray(value)) throw new Error("WORKFLOW.md watch must be a map");
  const raw = value as Map;
  for (const key of ["issues", "pull_requests"]) {
    if (raw[key] !== undefined && typeof raw[key] !== "boolean") throw new Error(`WORKFLOW.md watch.${key} must be true or false`);
  }
  const ci = typeof raw.ci === "string" ? [raw.ci] : raw.ci ?? [];
  if (!Array.isArray(ci) || ci.some((b) => typeof b !== "string" || b.trim() === "")) throw new Error("WORKFLOW.md watch.ci must be a branch or a list of branches");
  return { issues: raw.issues === true, pullRequests: raw.pull_requests === true, ci: [...new Set(ci as string[])] };
}

export function parseWorkflow(source: string | undefined): Workflow {
  let front: Map = {};
  let body = "";
  if (source !== undefined) {
    const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(source);
    if (match) {
      const parsed = parseYaml(match[1] ?? "") as unknown;
      if (parsed !== null && (typeof parsed !== "object" || Array.isArray(parsed))) throw new Error("WORKFLOW.md front matter must be a map");
      front = map(parsed);
      body = (match[2] ?? "").trim();
    } else {
      body = source.trim();
    }
  }
  const agent = map(front.agent);
  const hooks = map(map(front.workspace).hooks ?? front.hooks);
  const codex = map(front.codex);
  const driver = agent.driver;
  if (driver !== undefined && driver !== "codex" && driver !== "claude") throw new Error("WORKFLOW.md agent.driver must be codex or claude");
  const sandbox = codex.sandbox;
  if (sandbox !== undefined && !SANDBOXES.includes(sandbox as (typeof SANDBOXES)[number])) throw new Error("WORKFLOW.md codex.sandbox is not a Codex sandbox mode");
  const model = text(agent.model);
  const maxTurns = positiveInt(agent.max_turns);
  const claudeModel = text(map(front.claude).model);
  const hook = (name: keyof Omit<Hooks, "timeout_ms">): Partial<Hooks> => {
    const script = text(hooks[name]);
    return script === undefined ? {} : { [name]: script };
  };
  return {
    watch: parseWatch(front.watch),
    ...(driver !== undefined && { driver }),
    ...(model !== undefined && { model }),
    ...(maxTurns !== undefined && { maxTurns }),
    hooks: { ...hook("after_create"), ...hook("before_run"), ...hook("after_run"), ...hook("before_remove"), timeout_ms: positiveInt(hooks.timeout_ms) ?? 60_000 },
    codex: {
      ...(sandbox !== undefined && { sandbox: sandbox as (typeof SANDBOXES)[number] }),
      networkAccess: codex.network_access === true,
      ...(codex.config !== undefined && { config: map(codex.config) }),
    },
    claude: { ...(claudeModel !== undefined && { model: claudeModel }) },
    template: body === "" ? DEFAULT_TEMPLATE : body,
    source: source === undefined ? "default" : "repo",
  };
}

export function loadWorkflow(workspace: string): Workflow {
  let text: string | undefined;
  try {
    text = readFileSync(join(workspace, "WORKFLOW.md"), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
  }
  return parseWorkflow(text);
}

const liquid = new Liquid({ strictVariables: true, strictFilters: true });

export function renderPrompt(template: string, vars: Record<string, unknown>): string {
  return liquid.parseAndRenderSync(template, vars).trim();
}

export interface WorkerResult {
  status: "ready" | "waiting" | "blocked";
  summary: string;
  title?: string;
  /** A review's verdict: a finding should be fixed before merging. */
  changes?: boolean;
}

/** The last `<tack-result>{…}</tack-result>` block of an answer, if well formed. */
export function parseResult(answer: string | undefined): WorkerResult | undefined {
  if (!answer) return undefined;
  const blocks = [...answer.matchAll(/<tack-result>\s*([\s\S]*?)\s*<\/tack-result>/g)];
  const last = blocks.at(-1)?.[1];
  if (last === undefined) return undefined;
  try {
    const raw = JSON.parse(last) as Record<string, unknown>;
    if (raw.status !== "ready" && raw.status !== "waiting" && raw.status !== "blocked") return undefined;
    return {
      status: raw.status,
      summary: typeof raw.summary === "string" ? raw.summary : "",
      ...(typeof raw.title === "string" && raw.title.trim() !== "" && { title: raw.title.trim() }),
      ...(typeof raw.changes === "boolean" && { changes: raw.changes }),
    };
  } catch {
    return undefined;
  }
}

/** The answer without its result block, for a GitHub comment. */
export function stripResult(answer: string): string {
  return answer.replace(/<tack-result>[\s\S]*?<\/tack-result>/g, "").trim();
}
