/**
 * What agents and plugins do, told as it happens: a run, an agent, a tool
 * call, a command inside an agent. Whoever does the work calls `report`;
 * `@tack/footage` follows and records it. Neither knows the other, and with
 * nobody following a report costs nothing. It carries names and times only:
 * never an argument, a prompt, a path or a file's contents.
 */
import { channel } from "node:diagnostics_channel";

export type ActivityKind = "run" | "agent" | "item" | "tool" | "command" | "file" | "job";
export type Outcome = "ok" | "failed" | "cancelled";

export interface Activity {
  /** The same for every report about one thing; the id of an agent is its session or child id. */
  id: string;
  kind: ActivityKind;
  name?: string;
  /** The plugin it belongs to. */
  plugin?: string;
  /** What started it: the id of an agent, a tool call, an item or a run; or a session. */
  parent?: string;
  /** The session it belongs to; without it, its parent's. */
  session?: string;
  /** The agent or session that did it (a call, a command). */
  agent?: string;
  run?: string;
  /** The work item an agent works for. */
  item?: string;
  /** An agent's step; the step an item waits for; of a run, all its steps in order, separated by commas. */
  step?: string;
  /** Epoch milliseconds; now when absent. */
  at?: number;
  /** Set once it is over. An item reported again without it goes on. */
  outcome?: Outcome;
  /** How long it took, where the reporter knows better than the time between two reports. */
  ms?: number;
  /** Of a run: how many agents may work at once. */
  size?: number;
  /** Known only roughly: it fills what is not known yet and replaces nothing. */
  rough?: boolean;
}

const activities = channel("tack:activity");

export function report(activity: Activity): void {
  if (activities.hasSubscribers) activities.publish(activity);
}

/** Hear every report of this process; returns the way to stop. */
export function follow(listener: (activity: Activity) => void): () => void {
  const heard = (message: unknown): void => listener(message as Activity);
  activities.subscribe(heard);
  return () => void activities.unsubscribe(heard);
}

const SHELL = /^(?:\S*\/)?(?:ba|z|da)?sh\s+-\w*c\s+/;
/** Words before the program a command is about, and commands that say nothing about it. */
const PREFIX = new Set(["sudo", "env", "time", "nohup", "exec", "command", "then", "do", "else", "if", "while", "until", "!", "{", "("]);
const SETUP = new Set(["cd", "set", "export", "source", ".", "unset", "pushd", "popd", "umask", "ulimit", "trap", "true", ":", "for", "case", "local", "declare", "mkdir", "echo", "printf", "sleep", "wait", "fi", "done"]);
const PROGRAM = /^[\w./+-]{1,120}$/;

/** The bare words of a shell line up to each separator. A word with a quote, a variable or a substitution in it is "". */
function* segments(line: string): Generator<string[]> {
  let words: string[] = [];
  let word: string | undefined;
  let plain = true;
  let quote = "";
  let depth = 0;
  const end = (): void => {
    if (word !== undefined) words.push(plain ? word : /^\w+=/.exec(word)?.[0] ?? "");
    word = undefined;
    plain = true;
  };
  for (let i = 0; i < line.length; i += 1) {
    const c = line[i]!;
    if (quote !== "") {
      if (c === "\\" && quote === '"') i += 1;
      else if (c === quote) quote = "";
      continue;
    }
    if (c === "'" || c === '"' || c === "`" || c === "\\" || c === "$") {
      word ??= "";
      plain = false;
      if (c === "\\") i += 1;
      else if (c !== "$") quote = c;
      else if (line[i + 1] === "(" || line[i + 1] === "{") {
        depth += 1;
        i += 1;
      }
    } else if (depth > 0) {
      if (c === "(" || c === "{") depth += 1;
      else if (c === ")" || c === "}") depth -= 1;
    } else if (c === " " || c === "\t") end();
    else if (c === "\n" || c === ";" || c === "&" || c === "|") {
      end();
      if (words.length > 0) yield words;
      words = [];
    } else word = (word ?? "") + c;
  }
  // An open quote: what came after it is text, not words.
  if (quote === "" && depth === 0) end();
  if (words.length > 0) yield words;
}

/** What a shell command is, by the name of its program alone. Submitting a molq job counts as the job. */
export function commandOf(line: string): { kind: "command" | "job"; name: string } {
  let text = line.trim();
  const shell = SHELL.exec(text);
  if (shell !== null) {
    text = text.slice(shell[0].length);
    const quote = text[0];
    if (quote === "'" || quote === '"') text = text.slice(1, text.lastIndexOf(quote) > 0 ? text.lastIndexOf(quote) : undefined);
  }
  if (/\bmolq\b[^\n;|]*\bjob\s+submit\b/.test(text)) return { kind: "job", name: "molq" };
  let setup: string | undefined;
  for (const words of segments(text)) {
    const program = words.find((word) => !/^\w+=/.test(word) && !PREFIX.has(word));
    if (program === undefined || !PROGRAM.test(program)) continue;
    const name = program.slice(program.lastIndexOf("/") + 1).slice(0, 40);
    if (name === "") continue;
    if (!SETUP.has(name)) return { kind: "command", name };
    setup ??= name;
  }
  return { kind: "command", name: setup ?? "shell" };
}

/** The events of a harness session this needs (`HarnessEvent` of @tack/harness). */
type NativeEvent =
  | { type: "tool.before"; tool: string; callId: string; arguments?: unknown; source: "plugin" | "native" }
  | { type: "tool.after"; tool: string; callId: string; ok: boolean; source: "plugin" | "native" }
  | { type: "subagent.start"; agentId: string; role?: string }
  | { type: "subagent.end"; agentId: string }
  | { type: "turn.start" | "turn.end" | "message" };

const EDITS = new Set(["edit", "Edit", "Write", "MultiEdit", "NotebookEdit"]);

function callOf(tool: string, args: unknown, plugin: string): Pick<Activity, "kind" | "name" | "plugin"> {
  if (tool === "shell" || tool === "Bash") return commandOf(typeof args === "string" ? args : String((args as { command?: unknown } | undefined)?.command ?? ""));
  if (EDITS.has(tool)) return { kind: "file", name: "edit" };
  const dot = tool.indexOf(".");
  return dot > 0 ? { kind: "tool", plugin: tool.slice(0, dot), name: tool.slice(dot + 1) } : { kind: "tool", plugin, name: tool };
}

/**
 * A listener that reports what an engine (Codex, Claude Code) does with its own
 * tools, for the agent it runs as. DSH's registry tells of plugin tools; where
 * they do not come from it, `plugin` is whose they are.
 */
export function reportNative(agent: string, engine: string, plugin?: string): (event: NativeEvent) => void {
  const open = new Map<string, Activity>();
  const start = (activity: Activity): void => {
    open.set(activity.id, activity);
    report(activity);
  };
  const end = (id: string, outcome: Outcome, otherwise?: Activity): void => {
    const activity = open.get(id) ?? otherwise;
    open.delete(id);
    if (activity !== undefined) report({ ...activity, outcome });
  };
  const call = (event: { tool: string; callId: string; source: "plugin" | "native"; arguments?: unknown }): Activity => ({
    id: `${agent}/${event.callId}`,
    agent,
    ...(event.source === "native" ? callOf(event.tool, event.arguments, engine) : { kind: "tool", name: event.tool, plugin }),
  });
  return (event) => {
    if ("source" in event) {
      if (event.source === "plugin" && plugin === undefined) return;
      if (event.type === "tool.before") start(call(event));
      else end(`${agent}/${event.callId}`, event.ok ? "ok" : "failed", call(event));
    } else if (event.type === "subagent.start") start({ id: event.agentId, kind: "agent", parent: agent, plugin: engine, name: event.role ?? engine });
    else if (event.type === "subagent.end") end(event.agentId, "ok");
    // Codex does not say when a subagent ends, and an interrupted command ends without a word: at the latest with the turn.
    else if (event.type === "turn.end") for (const id of [...open.keys()]) end(id, "ok");
  };
}
