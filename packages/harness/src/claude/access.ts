/**
 * The access level of a Claude Code session, as options its CLI enforces.
 *
 * Nobody answers a permission prompt here, so the SDK's permission callback
 * decides every call the CLI asks about, and what the level never allows is not
 * offered to the model at all. Shell commands run in the CLI's own OS sandbox at
 * `workspace-write`; a machine without one ends the session with the reason
 * instead of running wider. Plan mode is not used for `read-only`: it also stops
 * the plugins' tools.
 */
import { realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, join, relative, resolve, sep } from "node:path";
import type { CanUseTool, Options } from "@anthropic-ai/claude-agent-sdk";
import type { Permissions } from "../types.js";

/** The native tools of a read-only session. ToolSearch loads the plugins' tools when there are many. */
const READ_TOOLS = ["Read", "Grep", "Glob", "WebFetch", "WebSearch", "ToolSearch", "TodoWrite", "Task", "TaskOutput", "TaskStop"];
/** `Task` under its later name, as the CLI may ask for it. */
const ALLOWED_READING: ReadonlySet<string> = new Set([...READ_TOOLS, "Agent"]);

/** Tools that write one file, and the input that names it. */
const FILE_TOOLS: Readonly<Record<string, string>> = { Write: "file_path", Edit: "file_path", MultiEdit: "file_path", NotebookEdit: "notebook_path" };

/** Allowed at `workspace-write` besides reading and the file tools: the sandboxed shell, and what only steers the session. */
const ALLOWED_WORKING: ReadonlySet<string> = new Set([
  ...ALLOWED_READING, "Bash", "BashOutput", "KillShell", "Monitor", "SandboxNetworkAccess",
  "Skill", "Workflow", "EnterPlanMode", "ExitPlanMode", "ListAgents", "SendMessage", "ReportFindings", "AskUserQuestion",
]);

/** They run git outside the sandbox, and write beside the working directory. */
const UNSANDBOXED_TOOLS = ["EnterWorktree", "ExitWorktree"];

type Access = Pick<Options, "permissionMode" | "canUseTool" | "tools" | "disallowedTools" | "sandbox">;

/** `path` with its symbolic links resolved, as far as it exists. */
function realPath(path: string): string {
  try {
    return realpathSync(path);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "ENOENT" || dirname(path) === path) throw error;
    return join(realPath(dirname(path)), basename(path));
  }
}

const within = (path: string, root: string): boolean => path === root || path.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);

/** Whether a file tool may write `path`: in the working directory (its `.git` excepted, as hooks there run outside any sandbox) or a temporary one. */
export function writable(path: string, cwd: string): boolean {
  try {
    const target = realPath(resolve(cwd, path.replace(/^~(?=\/|$)/, homedir())));
    const root = realPath(cwd);
    if (within(target, root)) return !relative(root, target).split(sep).includes(".git");
    return [tmpdir(), "/tmp"].some((dir) => within(target, realPath(dir)));
  } catch {
    return false; // a link that loops, a directory that cannot be read: not known to be inside
  }
}

/** The answer to every call the CLI asks about. A tool nobody has placed at a level is refused there. */
export function toolPolicy(permissions: Permissions, cwd: string, pluginPrefix: string): CanUseTool {
  const refusal = (tool: string, input: Record<string, unknown>): string | undefined => {
    if (permissions === "full" || tool.startsWith(pluginPrefix)) return undefined;
    if (permissions === "read-only") return ALLOWED_READING.has(tool) ? undefined : `${tool} is not available: this session is read-only.`;
    const field = FILE_TOOLS[tool];
    if (field === undefined) return ALLOWED_WORKING.has(tool) ? undefined : `${tool} is not available to a session that may only write its workspace.`;
    const path = input[field];
    return typeof path === "string" && writable(path, cwd) ? undefined : `${tool} may only write inside ${cwd} (not its .git) or the temporary directory.`;
  };
  return async (tool, input) => {
    const message = refusal(tool, input);
    return message === undefined ? { behavior: "allow", updatedInput: input } : { behavior: "deny", message };
  };
}

export function claudeAccess(permissions: Permissions, cwd: string, pluginPrefix: string): Access {
  const asked = { permissionMode: "default" as const, canUseTool: toolPolicy(permissions, cwd, pluginPrefix) };
  if (permissions === "full") return asked;
  if (permissions === "read-only") return { ...asked, tools: READ_TOOLS };
  return {
    ...asked,
    disallowedTools: UNSANDBOXED_TOOLS,
    sandbox: { enabled: true, failIfUnavailable: true, autoAllowBashIfSandboxed: true, allowUnsandboxedCommands: false },
  };
}
