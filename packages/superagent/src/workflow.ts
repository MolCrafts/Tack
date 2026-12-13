/**
 * Per-repository policy in `WORKFLOW.md` (Symphony's format): YAML front
 * matter plus a Liquid prompt body, read from the task's workspace checkout so
 * it follows the branch being worked on. Unknown keys are ignored; unknown
 * template variables fail the attempt (strict rendering).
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

export interface Workflow {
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
CI failed on the commit last pushed for this task ({{ ci_sha }}). You cannot read GitHub, so the orchestrator fetched the failing checks:
{% for c in ci %}
### {{ c.name }} ({{ c.conclusion }}) {{ c.url }}
{% if c.summary != "" %}{{ c.summary }}
{% endif %}{% if c.excerpt != "" %}Log excerpt:
~~~
{{ c.excerpt }}
~~~
{% endif %}{% if c.log_path != "" %}Full log: {{ c.log_path }}
{% endif %}{% endfor %}
Find the cause in these logs before changing anything. Reproduce it locally when you can. If the failure has nothing to do with this change (flaky, or already broken on the base branch), say so and end with status "waiting" instead of working around it.
{% endif %}
You are in a git checkout of {{ repo }} on branch \`{{ branch }}\` (based on \`{{ base }}\`). This is attempt {{ attempt }}.
{% if note %}Note from the orchestrator: {{ note }}
{% endif %}
Work rules:
- Make the change in this checkout, run the relevant tests, and commit with clear messages. Do not push, and do not call the GitHub API: the orchestrator pushes your commits, opens or updates the pull request, and posts your summary.
- Keep the change focused on the request. If the request is a question, answer it without changing code.
- If you cannot proceed without a decision from a person, stop and ask.

End your final message with exactly one result block:
<tack-result>{"status": "ready" | "waiting" | "blocked", "summary": "what you did or what you need, in a few sentences", "title": "a pull request title (when status is ready and you committed)"}</tack-result>
"ready" means the work is committed and verified; "waiting" means you asked a person a question; "blocked" means you cannot finish.`;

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
    return { status: raw.status, summary: typeof raw.summary === "string" ? raw.summary : "", ...(typeof raw.title === "string" && raw.title.trim() !== "" && { title: raw.title.trim() }) };
  } catch {
    return undefined;
  }
}

/** The answer without its result block, for a GitHub comment. */
export function stripResult(answer: string): string {
  return answer.replace(/<tack-result>[\s\S]*?<\/tack-result>/g, "").trim();
}
