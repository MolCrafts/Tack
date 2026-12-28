/**
 * `attach.describeAgentApi`: every method with the JSON Schema of its one
 * request argument and the error codes, so a client (an agent, a harness,
 * `tack mcp serve`) can call the API without reading this package.
 */
import { z } from "zod";
import type { AttachDescription, AttachJson } from "./contract.js";
import { answerSchema, invokeSchema, listSchema, messageSchema, startSchema } from "./service.js";

// Built on first use: this module and ./service.js import each other.
const methods = (): readonly { name: string; summary: string; request: z.ZodType | null }[] => {
const session = z.object({ sessionId: z.string().describe("The Session id (`session-…`).") });
const cursor = z.number().int().min(-1).describe("Return only entries after this cursor (from the last state).");

return [
  { name: "describeAgentApi", summary: "This description: methods, request schemas and error codes.", request: null },
  { name: "agentCatalog", summary: "Workspaces, modes (agent presets), permission presets and models to start a task with.", request: null },
  { name: "listAgentSessions", summary: "Sessions on this host, newest first: title, workspace, whether interactions wait for the caller. Paged.", request: listSchema },
  { name: "startAgentTask", summary: "Create a Session in a workspace and queue its first prompt, optionally in plan mode; interactions are routed to the caller by default.", request: startSchema },
  { name: "readAgentSession", summary: "A Session's status (running, waiting, idle), held interactions, how its last turn after the cursor ended (outcome), and the condensed log after the cursor; when truncated is true, read on with after = cursor.", request: session.extend({ after: cursor.optional() }) },
  { name: "waitAgentSession", summary: "Long poll: returns when an interaction needs an answer, a turn ended after the cursor (outcome is not null), or the timeout (at most 60 s) passed.", request: session.extend({ after: cursor.optional(), timeoutMs: z.number().int().min(0).max(60_000).optional() }) },
  { name: "sendAgentMessage", summary: "Queue a follow-up prompt, or steer the running turn.", request: session.extend(messageSchema.shape) },
  { name: "setAgentPlanMode", summary: "Enter or leave the Session's plan mode.", request: session.extend({ active: z.boolean() }) },
  { name: "routeAgentInteractions", summary: "Hand the Session's questions, plan reviews and approvals to the caller (agent) or the browser.", request: session.extend({ route: z.enum(["agent", "browser"]) }) },
  { name: "answerAgentInteraction", summary: "Answer a held question or plan review (answers, or selected/custom), or decide an approval (decision).", request: session.extend({ interactionId: z.string() }).extend(answerSchema.shape) },
  { name: "stopAgentSession", summary: "Cancel the Session's running turn.", request: session },
  { name: "readAgentJobs", summary: "The background jobs a Session owns: shell commands, compute, autodev, research executions, …", request: session },
  { name: "listAgentTools", summary: "The tools the Session's agent sees, with their argument schemas: plugin tools such as lab_plan_*, compute_*, molab_*.", request: session },
  { name: "invokeAgentTool", summary: "Run one of the Session's tools directly, as its agent, under the same policy and approvals; nothing is added to the conversation. A tool that fails answers with isError.", request: session.extend(invokeSchema.shape) },
];
};

const ERRORS = [
  { code: "gateway/bad-request", meaning: "The request does not match the method's schema, or names a mode, model or permission preset the host does not have; the message says which." },
  { code: "attach/denied", meaning: "The caller is not the host's owner (log in with the launch link)." },
  { code: "attach/not-found", meaning: "No such Session, workspace, interaction or tool." },
  { code: "attach/conflict", meaning: "The Session already holds other input, or the interaction is no longer waiting." },
  { code: "attach/unavailable", meaning: "The host lacks a service this needs (mode, plan mode, jobs, tools)." },
  { code: "attach/failed", meaning: "The host failed in a way it did not expect; its log has the reason. Trying again may help." },
  { code: "attach/closed", meaning: "The host is stopping." },
  { code: "gateway/cancelled", meaning: "The caller cancelled the request." },
];

export function describeApi(): AttachDescription {
  return {
    version: 1, api: 2, namespace: "attach",
    methods: methods().map(({ name, summary, request }) => ({ name, summary, request: request === null ? null : z.toJSONSchema(request, { unrepresentable: "any" }) as { [key: string]: AttachJson } })),
    errors: ERRORS,
  };
}
