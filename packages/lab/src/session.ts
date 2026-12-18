/**
 * Where a DSH session's records go, read structurally from the host's
 * services so this package imports no runtime: the session's working
 * directory (DSH's `workingDirectory` service, else the session header),
 * then the molab workspace enclosing it or the DSH workspace containing it.
 */
import { resolveWorkspaceRoot } from "./workspace.js";

type Get = (name: string) => unknown;

/** The directory a session works in, or undefined. */
export function sessionCwd(get: Get, agent: unknown): string | undefined {
  if (agent === undefined || agent === null) return undefined;
  const session = (agent as { session?: unknown }).session;
  const service = get("workingDirectory") as { get(session: unknown): string } | undefined;
  try {
    if (service !== undefined) return service.get(session);
  } catch {
    // fall through to the header
  }
  const cwd = (session as { header?: { cwd?: unknown } } | undefined)?.header?.cwd;
  return typeof cwd === "string" ? cwd : undefined;
}

/** The DSH workspaces registered on the host, by path. */
export function hostWorkspaces(get: Get): string[] {
  try {
    return (get("workspaceRegistry") as { list(): { path: string }[] } | undefined)?.list().map((workspace) => workspace.path) ?? [];
  } catch {
    return [];
  }
}

/** The workspace root for a session's records, or undefined (nothing is kept). */
export function sessionWorkspaceRoot(get: Get, agent: unknown): string | undefined {
  const cwd = sessionCwd(get, agent);
  return cwd === undefined ? undefined : resolveWorkspaceRoot(cwd, hostWorkspaces(get));
}

/** The calling session's id, when the agent carries one. */
export function sessionIdOf(agent: unknown): string | undefined {
  const id = (agent as { session?: { id?: unknown } } | undefined)?.session?.id;
  return typeof id === "string" || typeof id === "number" ? String(id) : undefined;
}
