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

/** What a here-document feeds a command is text, not commands. */
const HEREDOC = /(<<-?[ \t]*(['"]?)([\w.-]+)\2[^\n]*)\n(?:[\s\S]*?\n)??[ \t]*\3(?=\n|$)/g;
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

/** The line that a shell was given with -c, or the line itself. */
function inner(line: string): string {
  let text = line.trim();
  const shell = SHELL.exec(text);
  if (shell !== null) {
    text = text.slice(shell[0].length);
    const quote = text[0];
    if (quote === "'" || quote === '"') text = text.slice(1, text.lastIndexOf(quote) > 0 ? text.lastIndexOf(quote) : undefined);
  }
  return text.replace(HEREDOC, "$1");
}

/** The program a segment runs and the words after it. */
function programOf(words: readonly string[]): { name: string; rest: readonly string[] } | undefined {
  const at = words.findIndex((word) => !/^\w+=/.test(word) && !PREFIX.has(word));
  const program = words[at];
  if (program === undefined || !PROGRAM.test(program)) return undefined;
  const name = program.slice(program.lastIndexOf("/") + 1).slice(0, 40);
  return name === "" ? undefined : { name, rest: words.slice(at + 1) };
}

/** What a shell command is, by the name of its program alone. Submitting a molq job counts as the job. */
export function commandOf(line: string): { kind: "command" | "job"; name: string } {
  const text = inner(line);
  if (/\bmolq\b[^\n;|]*\bjob\s+submit\b/.test(text)) return { kind: "job", name: "molq" };
  let setup: string | undefined;
  for (const words of segments(text)) {
    const name = programOf(words)?.name;
    if (name === undefined) continue;
    if (!SETUP.has(name)) return { kind: "command", name };
    setup ??= name;
  }
  return { kind: "command", name: setup ?? "shell" };
}

/** Programs that only look at files, or say what is there: they take no time worth a name beside another one in the same line. */
const LOOKS = new Set(["rg", "grep", "sed", "cat", "head", "tail", "ls", "find", "wc", "awk", "cut", "sort", "uniq", "diff", "stat", "test", "[", "[[", "pwd", "which", "jq", "tr", "xargs", "tee", "nl", "git"]);
/** Programs that say little without the word after them, and those that run another program. */
const VERBS = new Set(["git", "npm", "pnpm", "yarn", "cargo", "go", "docker", "make", "ninja", "molq", "tack", "gh", "pip", "uv", "ruff", "molci"]);
const RUNNERS: Record<string, readonly string[]> = { uv: ["run"], npm: ["run", "exec"], pnpm: ["run", "exec"], poetry: ["run"], npx: [], uvx: [], python: ["-m"], python3: ["-m"], timeout: [] };
/** Options of those that take the next word with them. */
const VALUED = new Set(["-C", "-c", "--extra", "--with", "--group", "--package", "--project", "--directory", "--python", "-p", "--prefix", "-w", "--workspace", "--service", "-k", "-s"]);
/** A shell with its line in quotes, after anything whose own quotes are closed. */
const WRAPPED = /^(?:[^'"`]|"[^"]*"|'[^']*')*?(?:^|[\s/])(?:ba|z|da)?sh\s+-\w*c\s+(['"])/;
const WORD = /^[a-z][\w:.-]{0,30}$/i;

/** What a line runs in the end, where a script or a program of the project is given a shell line to run ("check.sh run bash -c '…'"). */
function innermost(line: string): string {
  let text = inner(line);
  for (let found = WRAPPED.exec(text); found !== null; found = WRAPPED.exec(text)) {
    const quoted = text.slice(found[0].length);
    const end = quoted.lastIndexOf(found[1]!);
    text = (end > 0 ? quoted.slice(0, end) : quoted).replaceAll("'\\''", "'").replace(HEREDOC, "$1");
  }
  return text;
}

/** The same for whoever looks for where time went: of a line with several programs the one that does the work, and what it was told to do ("uv run pytest", "npm run build", "molq job wait"). Never an argument beyond that. */
export function detailOf(line: string): string {
  let found: { name: string; rest: readonly string[] } | undefined;
  for (const words of segments(innermost(line))) {
    const one = programOf(words);
    if (one === undefined || SETUP.has(one.name)) continue;
    // Following a job is what a line waits in, whatever comes before it.
    if (one.name === "molq" && /^job (?:.* )?wait\b/.test(one.rest.filter((word) => WORD.test(word)).join(" "))) return "molq job wait";
    if (found === undefined || (LOOKS.has(found.name) && !LOOKS.has(one.name))) found = one;
  }
  if (found === undefined) return commandOf(line).name;
  const said = [found.name];
  let { name, rest } = found;
  for (let depth = 0; depth < 3; depth += 1) {
    const lead = RUNNERS[name] ?? (name.endsWith(".sh") ? ["run"] : undefined);
    const words = rest.filter((word, at) => (!word.startsWith("-") || word === "-m") && !VALUED.has(rest[at - 1] ?? ""));
    if (lead !== undefined && (lead.length === 0 || lead.includes(words[0] ?? ""))) {
      const at = lead.length === 0 ? 0 : 1;
      const next = name === "timeout" ? words.find((word) => !/^\d/.test(word)) : words[at];
      if (at === 1) said.push(words[0]!);
      if (next === undefined || !PROGRAM.test(next)) break;
      const short = next.slice(next.lastIndexOf("/") + 1).slice(0, 40);
      said.push(short);
      // What `npm run` starts is a script of the project, no program.
      if (name === "npm" || name === "pnpm") break;
      rest = words.slice(words.indexOf(next) + 1);
      name = short;
      continue;
    }
    if (name === "molq") said.push(...words.filter((word) => WORD.test(word)).slice(0, 2));
    else if ((VERBS.has(name) || lead !== undefined) && words[0] !== undefined && WORD.test(words[0]) && !/^python3?$/.test(name)) said.push(words[0]);
    break;
  }
  return said.join(" ");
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
