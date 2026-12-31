/**
 * The flow's stage commands as tools. Each tool is a thin call into the stage
 * implementation; its actions and arguments are the stage commands and their
 * options (`--task-dir` → task_dir, `--package-dir` → package_dir, ...). A
 * refusal returns as a tool error with the stage's reason.
 */
import type { ToolDefinition, ToolCallContext } from "@tack/harness";
import { FlowError } from "./files.js";
import { intakeFinalize, intakePrepare } from "./intake.js";
import { reopenInquiry, researchAction, researchEvent, researchHelp, researchStatus } from "./research.js";
import { briefFinalize, briefPrepare } from "./brief.js";
import { authorFinalize, authorPrepare } from "./author.js";
import { adjudicate, blindDecide, blindPrepare, blindRecord, blindResolveReview, blindServiceReady } from "./blind.js";
import { experienceFinalize, experienceInterviewReady, experiencePrepare } from "./experience.js";
import { reconstructFinalize, reconstructInterviewReady, reconstructPrepare } from "./reconstruct.js";
import { freezePrepare, publishFinalize, publishFreeze, publishPrepare } from "./publish.js";

type Args = Record<string, unknown>;
const str = (description: string) => ({ type: "string", description });
const obj = (description: string) => ({ type: "object", description });
const TASK = str("The task directory (inputs/, skillbank/, artifacts/ ... live under it).");

function need(args: Args, key: string): string {
  const value = args[key];
  if (typeof value !== "string" || value === "") throw new FlowError(`${key} is required`);
  return value;
}

function optional(args: Args, key: string): string | undefined {
  return typeof args[key] === "string" && args[key] !== "" ? (args[key] as string) : undefined;
}

function tool(name: string, description: string, actions: string[], properties: Record<string, unknown>, run: (action: string, args: Args) => unknown): ToolDefinition {
  return {
    name,
    description,
    parameters: { type: "object", properties: { action: { type: "string", enum: actions }, ...properties }, required: ["action"], additionalProperties: false },
    execute: (args: never, _context: ToolCallContext) => {
      const a = args as Args;
      const refuse = (error: unknown): never => {
        if (error instanceof FlowError) throw new Error(JSON.stringify({ ready: false, error: error.message }), { cause: error });
        throw error;
      };
      try {
        const result = run(String(a.action), a);
        return result instanceof Promise ? result.catch(refuse) : result;
      } catch (error) {
        return refuse(error);
      }
    },
  };
}

/** The authoring part: Stage01-03, live inquiry, Stage06-08. */
export function authoringTools(): ToolDefinition[] {
  return [
    tool("taskforge_intake", "Stage01 inputs and environment readiness. `prepare` takes the request object (schema_version 1, artifact_root, materials, brief, execution, requirements, validation, researcher, skillbank, task_id?, question_id?) and snapshots the inputs into the task directory; `finalize` takes the agent's environment config (schema_version 1, ready, checked_by, checked_at, checks, runtime) and, when ready, publishes inputs/input-manifest.json.", ["prepare", "finalize"],
      { request: obj("prepare: the Stage01 request."), task_dir: TASK, environment_config: obj("finalize: the environment config.") },
      (action, args) => (action === "prepare" ? intakePrepare(args.request) : intakeFinalize(need(args, "task_dir"), args.environment_config))),
    tool("taskforge_research", "Live inquiry of the brief, author, experience and difficulty stages (contracts/live-inquiry.md). Mutations (ask, investigate, dispatch, bind, complete, review, finish, reopen) take one request object; help, status and event are read-only (status: optional stage; event: stage, event_number, run_id?). dispatch returns the exact host call to make (requested_tool, requested_arguments); bind and complete record that call and the agent's actual final reply.", ["help", "status", "event", "ask", "investigate", "dispatch", "bind", "complete", "review", "finish", "reopen", "answer"],
      { task_dir: TASK, request: obj("The action's request object (fields as `help` lists)."), stage: str("status/event: the stage."), event_number: str("event: the event number."), run_id: str("event: a run id."), topic: str("help: one action.") },
      (action, args) => {
        if (action === "help") return researchHelp(optional(args, "topic"));
        if (action === "status") return researchStatus(need(args, "task_dir"), optional(args, "stage"));
        if (action === "event") return researchEvent(need(args, "task_dir"), need(args, "stage"), need(args, "event_number"), optional(args, "run_id"));
        if (action === "reopen") return reopenInquiry(need(args, "task_dir"), args.request);
        return researchAction(need(args, "task_dir"), action, args.request);
      }),
    tool("taskforge_brief", "Stage02 research and design brief. `prepare` opens the brief inquiry and writes inputs/brief/agent-context.json with citation_sources. For indexed materials, include exact {source, quote, finding} entries in the brief evidence array; `finalize` hands off QuestionDesignBrief.json and .md (inside the task) after the brief inquiry finished against them.", ["prepare", "finalize"],
      { task_dir: TASK, brief_json: str("finalize: QuestionDesignBrief.json path."), brief_md: str("finalize: QuestionDesignBrief.md path.") },
      (action, args) => (action === "prepare" ? briefPrepare(need(args, "task_dir")) : briefFinalize(need(args, "task_dir"), need(args, "brief_json"), need(args, "brief_md")))),
    tool("taskforge_author", "Stage03 initial package. `prepare` opens the author inquiry and writes inputs/author/agent-context.json; `finalize` checks the package (required paths, environment/resource.json, task.toml run contract) after the author inquiry finished against it, and publishes it to artifacts/<question_id>/v1/problems.", ["prepare", "finalize"],
      { task_dir: TASK, package_dir: str("finalize: the candidate package directory (inside the task).") },
      (action, args) => (action === "prepare" ? authorPrepare(need(args, "task_dir")) : authorFinalize(need(args, "task_dir"), need(args, "package_dir")))),
    tool("taskforge_experience", "Stage06 why a blind round was solved. `prepare` (optional revision vN) opens the experience inquiry; `interview-ready` records an optional question plan file; `finalize` records the experience card from a card draft file (inside the task) after the inquiry finished against it.", ["prepare", "interview-ready", "finalize"],
      { task_dir: TASK, revision: str("A recorded revision vN (default: current)."), plan: str("interview-ready: plan file path."), card: str("finalize: card draft file path.") },
      (action, args) => {
        if (action === "prepare") return experiencePrepare(need(args, "task_dir"), optional(args, "revision"));
        if (action === "interview-ready") return experienceInterviewReady(need(args, "task_dir"), need(args, "plan"), optional(args, "revision"));
        return experienceFinalize(need(args, "task_dir"), need(args, "card"), optional(args, "revision"));
      }),
    tool("taskforge_reconstruct", "Stage07 scientific reconstruction. `prepare` opens the difficulty inquiry (requires the Stage06 card); `interview-ready` records an optional plan; `finalize` publishes the revised package as the next revision vN+1 from a candidate directory and a design receipt file (both inside the task) after the inquiry finished against them.", ["prepare", "interview-ready", "finalize"],
      { task_dir: TASK, plan: str("interview-ready: plan file path."), package_dir: str("finalize: candidate package directory."), design: str("finalize: design receipt file path.") },
      (action, args) => {
        if (action === "prepare") return reconstructPrepare(need(args, "task_dir"));
        if (action === "interview-ready") return reconstructInterviewReady(need(args, "task_dir"), need(args, "plan"));
        return reconstructFinalize(need(args, "task_dir"), need(args, "package_dir"), need(args, "design"));
      }),
    tool("taskforge_publish", "Stage08 freeze and publication. `prepare` (validated route) or `freeze-prepare` (author-only) writes inputs/publish/agent-context.json; `finalize` / `freeze` check the edited candidate against inputs/publish/editorial-review.json and deliver problem/, source_materials/, trace/ to output_dir.", ["prepare", "freeze-prepare", "finalize", "freeze"],
      { task_dir: TASK, output_dir: str("The delivery directory."), package_dir: str("finalize/freeze: the edited candidate package.") },
      (action, args) => {
        if (action === "prepare") return publishPrepare(need(args, "task_dir"), need(args, "output_dir"));
        if (action === "freeze-prepare") return freezePrepare(need(args, "task_dir"), need(args, "output_dir"));
        if (action === "finalize") return publishFinalize(need(args, "task_dir"), need(args, "package_dir"), need(args, "output_dir"));
        return publishFreeze(need(args, "task_dir"), need(args, "package_dir"), need(args, "output_dir"));
      }),
  ];
}

/** The grading part: Stage04 receipts, round results and routing decisions. */
export function gradingTools(): ToolDefinition[] {
  return [
    tool("taskforge_blind", "Stage04 blind validation records. Planned tasks auto-record results. For planned evaluation_complete and blind_resisted decisions or resolutions include quality_review with evidence_id from the completion notice, reviewer, science, feasibility, difficulty and analysis. `prepare` binds the published package and protocol; `service-ready` records the execution service's readiness receipt file; Legacy `record` stores one attempt's result file (completed round, or platform failure that uses no round); `decide` records the routing decision file for the latest completed round; `resolve-review` resolves a needs_review decision from a review file.", ["prepare", "service-ready", "record", "decide", "resolve-review", "adjudicate"],
      { task_dir: TASK, receipt: str("service-ready: receipt file path."), result: str("record: result file path."), decision: str("decide: decision file path."), review: str("resolve-review or adjudicate: path to review JSON. For claims use reviewer, decision (upheld, dismissed or inconclusive), rationale, evidence_id from decide needs_review.") },
      (action, args) => {
        const task = need(args, "task_dir");
        if (action === "prepare") return blindPrepare(task);
        if (action === "service-ready") return blindServiceReady(task, need(args, "receipt"));
        if (action === "record") return blindRecord(task, need(args, "result"));
        if (action === "decide") return blindDecide(task, need(args, "decision"));
        if (action === "adjudicate") return adjudicate(task, need(args, "review"));
        return blindResolveReview(task, need(args, "review"));
      }),
  ];
}
