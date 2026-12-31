/**
 * Server side: the native session a development run belongs to. A run
 * started in the browser joins the open conversation; one started from a
 * terminal gets a new, titled session in its workspace (registered as a DSH
 * workspace when it is not one yet). Structural types only; no DSH import.
 */
import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { isAbsolute } from "node:path";

interface SessionController<A> {
  resolveAgent(sessionId: string): Promise<{ agent: A } | { error: unknown }>;
  create(request: { sessionId: string; workspaceId: string; agentPreset: string }): Promise<{ sessionId: string }>;
  rename(request: { sessionId: string; title: string }): Promise<unknown>;
}

interface WorkspaceRegistry {
  list(): readonly { id: string; path: string }[];
  create(path: string): Promise<{ id: string; path: string }>;
}

interface AgentPresets {
  resolve(id?: string): Promise<{ id: string; broken?: unknown }>;
}

/** Looks a host service up by name (a cordis context's `get`). */
export type SessionHost = (service: string) => unknown;

/** What the jobs service says when it cancels a job because Tack stops or the session's agent is closed, not because someone killed it (DSH `dsh-jobs-local`, `cancelForTeardown`). */
export const TEARDOWN = ["jobs service disposed", "owner disposed"];

const failure = (message: string, status: number) => Object.assign(new Error(message), { status });

function controllerOf<A>(get: SessionHost): SessionController<A> {
  const controller = get("sessionController") as SessionController<A> | undefined;
  if (controller === undefined) throw failure("this needs the web composition (tack web): no session controller", 503);
  return controller;
}

/** The live agent of an existing session. */
export async function agentOf<A>(get: SessionHost, sessionId: string): Promise<A> {
  const resolved = await controllerOf<A>(get).resolveAgent(sessionId);
  if ("error" in resolved) throw failure(`session ${sessionId} cannot be opened: ${String(resolved.error)}`, 404);
  return resolved.agent;
}

/** Whether a session still opens here: it may have been deleted, or this host has no sessions. */
export async function sessionExists(get: SessionHost, sessionId: string): Promise<boolean> {
  return agentOf(get, sessionId).then(() => true, () => false);
}

/** The directory a session works in: DSH's working-directory service, else the session's original project. */
export function sessionCwd(get: SessionHost, agent: unknown): string {
  const { session } = agent as { session: { header?: { cwd?: unknown } } };
  try {
    const service = get("workingDirectory") as { get(session: unknown): string } | undefined;
    if (service !== undefined) return service.get(session);
  } catch {
    // fall through to the header
  }
  return typeof session.header?.cwd === "string" ? session.header.cwd : process.cwd();
}

/** A new native session in `workspace` (an absolute directory), titled `title`, in the default mode. */
export async function openSession<A>(get: SessionHost, workspace: string, title: string): Promise<{ sessionId: string; agent: A }> {
  const controller = controllerOf<A>(get);
  const registry = get("workspaceRegistry") as WorkspaceRegistry | undefined;
  const presets = get("agentPresets") as AgentPresets | undefined;
  if (registry === undefined || presets === undefined) throw failure("this tack web cannot open sessions (no workspace registry or agent presets)", 503);
  if (!isAbsolute(workspace)) throw failure("workspace must be an absolute directory", 400);
  const path = await realpath(workspace).catch(() => {
    throw failure(`workspace directory does not exist: ${workspace}`, 404);
  });
  const found = registry.list().find((row) => row.path === path) ?? (await registry.create(path));
  const preset = await presets.resolve();
  if (preset.broken) throw failure(`the default mode ${preset.id} is unavailable`, 503);
  const sessionId = `session-${randomUUID()}`;
  await controller.create({ sessionId, workspaceId: found.id, agentPreset: preset.id });
  await controller.rename({ sessionId, title });
  return { sessionId, agent: await agentOf<A>(get, sessionId) };
}
