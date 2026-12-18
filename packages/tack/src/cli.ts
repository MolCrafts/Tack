/**
 * The `tack` command line. Parsing is pure: argv in, one Invocation out.
 *
 * `run` and `web` parse only what Tack owns (`--profile`, `--patch`) and hand
 * everything after their own flags to the booted app verbatim. Tack flags
 * therefore come first: the first token it does not recognise
 * starts the app's arguments, so `tack run --profile x --json hi` boots
 * profile x with app args `--json hi`, and `tack web --help` prints the
 * web app's own help.
 */
import { Command, CommanderError, InvalidArgumentError } from "commander";
import { type AgentInvocation, AgentCommandError, answerBody, parseModel, parseRoute, parseSeconds, parseWait } from "./agent.js";
import type { ModelInvocation } from "./models.js";
import { serverFromArgs, type AddOptions, type McpInvocation } from "./mcp.js";
import type { PluginAction } from "./plugin.js";

export type Invocation =
  | { mode: "help" }
  | { mode: "version" }
  | { mode: "doctor"; profile: string; dumpConfig: boolean; tools: boolean }
  | { mode: "check"; profile: string; targets: string[]; json: boolean; timeoutMs: number }
  | { mode: "plugin"; action: PluginAction; profile: string; names: string[] }
  | { mode: "run"; profile: string; patches: string[]; args: string[]; model?: string }
  | { mode: "web"; profile: string; patches: string[]; args: string[] }
  | ModelInvocation
  | McpInvocation
  | AgentInvocation
  | { mode: "command"; name: string; args: string[] }
  | { mode: "serve"; url?: string };

/** A plugin command as the parser sees it (see plugin-commands.ts). */
export interface CommandEntry {
  name: string;
  description: string;
  packageName: string;
}

export const DEFAULT_RUN_PROFILE = "default";
export const DEFAULT_WEB_PROFILE = "web";

const collect = (value: string, previous: string[] = []): string[] => [...previous, value];

const optionalProfile = (options: { profile?: string }): { profile?: string } =>
  options.profile !== undefined ? { profile: options.profile } : {};

function selectProfile(value: string, previous: string | undefined): string {
  if (previous !== undefined) throw new InvalidArgumentError("select a profile only once");
  if (value === "") throw new InvalidArgumentError("--profile needs a name");
  return value;
}

const HELP_AFTER = `
Tack flags (--profile, --patch, --model; for run also --json, --session-id,
--attach and its options) come first; the first unrecognised token starts the
app's own arguments, which are forwarded verbatim.

Examples:
  tack run "run the tests"            answer one task, print the result, exit
  echo "task" | tack run -            read the task from stdin
  tack run --help                     the task runner's own flags
  tack web                            serve DeepSeek Harness's web UI
  tack web --port 0 --no-open         let the OS pick a port, do not open a browser
  tack web --help                     the web app's own flags
  tack doctor                         report runtime, home, and profile state
  tack doctor --dump-config           print the composed default profile
  tack doctor --tools                 list the tools registered in the default profile
  tack check                          ask every agent the web profile runs (its model, each subagent) to answer
  tack check codex/gpt-6.2-astra claude-code/claude-fable-5-2
                                      check one model per backend before choosing it
  tack plugin add <package>           install a plugin into the default profile;
                                      commands it declares become \`tack <command>\`
  tack plugin list --profile supervise
                                      list the supervisor profile's plugins
  tack run --attach --plan "add tests"
                                      run the task on a running \`tack web\` (after \`tack agent login\`),
                                      in plan mode; it stops at the plan review
  tack agent answer <session> <interaction> --option Approve
                                      answer it; \`tack agent --help\` lists the other session commands
  tack model use anthropic/claude-sonnet-4-5
                                      switch the default model in every Tack profile
  tack run --model openai/gpt-5 "task"   use another model for one run
`;

/** Build the commander program. `resolved` receives the parsed invocation; `commands` are the plugins' own. */
export function buildProgram(resolve: (invocation: Invocation) => void, commands: readonly CommandEntry[] = []): Command {
  const program = new Command()
    .name("tack")
    .description("Tack: a general-purpose agent harness.")
    .usage("<command> [options]")
    .option("-V, --version", "print Tack and runtime versions")
    .addHelpText("after", HELP_AFTER)
    .exitOverride()
    .enablePositionalOptions()
    .action((options: { version?: boolean }) => {
      resolve(options.version ? { mode: "version" } : { mode: "help" });
    });

  program.command("version").description("print Tack and runtime versions").action(() => resolve({ mode: "version" }));

  program
    .command("run")
    .description("answer one task and exit")
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .argument("[args...]", "arguments for the app (see: tack run --help)")
    .option("--profile <name>", `Tack profile to boot (default: ${DEFAULT_RUN_PROFILE})`, selectProfile)
    .option("--patch <path>", "extra patch overlay applied after the profile layer (repeatable)", collect)
    .option(
      "--model <provider/model>",
      "use this model for this run only (saved settings are not changed)",
    )
    // Shared with the app: forwarded verbatim when the run is local.
    .option("--json", "machine-readable output")
    .option("--session-id <id>", "continue this session")
    // `--attach`: the task runs on a running `tack web` through its attach.* methods.
    .option("--attach", "run the task on a running `tack web` (log in once with `tack agent login`)")
    .option("--url <origin>", "with --attach: the `tack web` origin (default: the last login, or TACK_WEB_URL)")
    .option("--workspace <id-or-path>", "with --attach: workspace id or absolute directory (default: the current directory)")
    .option("--create-workspace", "with --attach: register --workspace when it is not a workspace yet")
    .option("--mode <preset>", "with --attach: agent preset (see `tack agent catalog`)")
    .option("--plan", "with --attach: enter plan mode first; the plan review waits for an answer")
    .option("--permission <preset>", "with --attach: permission preset")
    .option("--title <title>", "with --attach: session title")
    .option("--route <who>", "with --attach: who answers interactions: agent (default) or browser", usage(parseRoute))
    .option("--wait <seconds>", "with --attach: stop waiting after this long (default: until the turn ends or needs an answer)", usage(parseWait))
    .action((args: string[], options: RunOptions, command: Command) => {
      if (options.attach) {
        try { resolve(attachRun(args, options)); }
        catch (error) { command.error(`error: ${error instanceof Error ? error.message : String(error)}`, { code: "tack.run.attach" }); }
        return;
      }
      const attachOnly = (["url", "workspace", "createWorkspace", "mode", "plan", "permission", "title", "route", "wait"] as const)
        .filter((key) => options[key] !== undefined);
      if (attachOnly.length > 0) command.error(`error: ${attachOnly.map(flagName).join(", ")} needs --attach`, { code: "tack.run.attach-only" });
      // `--json` and `--session-id` belong to the local app; hand them back in front of its arguments.
      const appArgs = [...(options.json ? ["--json"] : []), ...(options.sessionId !== undefined ? ["--session-id", options.sessionId] : []), ...args];
      const base = { mode: "run" as const, profile: options.profile ?? DEFAULT_RUN_PROFILE, patches: options.patch ?? [], args: appArgs };
      resolve(options.model !== undefined ? { ...base, model: options.model } : base);
    });

  program
    .command("web")
    .description("serve DeepSeek Harness's web UI")
    .helpOption(false)
    .allowUnknownOption()
    .passThroughOptions()
    .argument("[args...]", "arguments for the web app (see: tack web --help)")
    .option("--profile <name>", `Tack profile to boot (default: ${DEFAULT_WEB_PROFILE})`, selectProfile)
    .option("--patch <path>", "extra patch overlay applied after the profile layer (repeatable)", collect)
    .action((args: string[], options: { profile?: string; patch?: string[] }) => {
      resolve({ mode: "web", profile: options.profile ?? DEFAULT_WEB_PROFILE, patches: options.patch ?? [], args });
    });

  const profileOption = "--profile <name>";
  const profileHelp = "apply to one Tack profile (default: every Tack profile)";
  const model = program.command("model").description("show, list, and switch the default model");
  model
    .command("show", { isDefault: true })
    .description("show the default model of each Tack profile")
    .option(profileOption, "show one Tack profile", selectProfile)
    .action((options: { profile?: string }) => resolve({ mode: "model", action: "show", ...optionalProfile(options) }));
  model
    .command("list")
    .description("list configured providers and their models")
    .option("--provider <id>", "only this provider")
    .option(profileOption, `profile to read (default: ${DEFAULT_RUN_PROFILE})`, selectProfile)
    .action((options: { profile?: string; provider?: string }) =>
      resolve({ mode: "model", action: "list", ...optionalProfile(options), ...(options.provider !== undefined && { provider: options.provider }) }),
    );
  model
    .command("use")
    .description("set the default model, e.g. `tack model use anthropic/claude-sonnet-4-5`")
    .argument("<provider/model>")
    .option(profileOption, profileHelp, selectProfile)
    .action((selection: string, options: { profile?: string }) =>
      resolve({ mode: "model", action: "use", selection, ...optionalProfile(options) }),
    );

  const provider = program.command("provider").description("configure model providers (DeepSeek is built in)");
  provider
    .command("list", { isDefault: true })
    .description("list routable providers in each Tack profile")
    .option(profileOption, "list one Tack profile", selectProfile)
    .action((options: { profile?: string }) => resolve({ mode: "provider", action: "list", ...optionalProfile(options) }));
  provider
    .command("add")
    .description("add a provider route: a built-in catalog (anthropic, openai, google, openrouter, …) or a custom endpoint")
    .argument("<id>")
    .option("--api-key-env <ref>", "credential reference holding the key, e.g. ANTHROPIC_API_KEY")
    .option("--display-name <name>", "name shown in selectors")
    .option("--api <protocol>", "custom endpoint protocol: openai-completions, openai-responses, anthropic-messages")
    .option("--base-url <url>", "custom endpoint base URL")
    .option("--model <id>", "model id offered by a custom endpoint (repeatable)", collect)
    .option(profileOption, profileHelp, selectProfile)
    .action((id: string, options: { apiKeyEnv?: string; displayName?: string; api?: string; baseUrl?: string; model?: string[]; profile?: string }) => {
      const custom = options.api !== undefined || options.baseUrl !== undefined || options.model !== undefined;
      if (custom && (options.api === undefined || options.baseUrl === undefined || options.model === undefined)) {
        throw new InvalidArgumentError("a custom endpoint needs --api, --base-url, and at least one --model");
      }
      if (options.api !== undefined && !["openai-completions", "openai-responses", "anthropic-messages"].includes(options.api)) {
        throw new InvalidArgumentError(`unknown --api "${options.api}"`);
      }
      const route = {
        ...(options.apiKeyEnv !== undefined && { apiKeyEnv: options.apiKeyEnv }),
        ...(options.displayName !== undefined && { displayName: options.displayName }),
        ...(options.api !== undefined && { api: options.api as "openai-completions" | "openai-responses" | "anthropic-messages" }),
        ...(options.baseUrl !== undefined && { baseURL: options.baseUrl }),
        ...(options.model !== undefined && { models: options.model.map((modelId) => ({ id: modelId })) }),
      };
      resolve({ mode: "provider", action: "add", id, route, ...optionalProfile(options) });
    });
  provider
    .command("remove")
    .description("remove a provider route added with `tack provider add`")
    .argument("<id>")
    .option(profileOption, profileHelp, selectProfile)
    .action((id: string, options: { profile?: string }) => resolve({ mode: "provider", action: "remove", id, ...optionalProfile(options) }));

  const auth = program.command("auth").description("store and inspect provider keys (shared by every Tack profile)");
  auth
    .command("set")
    .description("store a key read from stdin, e.g. `printf %s \"$KEY\" | tack auth set ANTHROPIC_API_KEY`")
    .argument("<ref>")
    .action((ref: string) => resolve({ mode: "auth", action: "set", ref }));
  auth
    .command("status", { isDefault: true })
    .description("show which keys are configured (values are never printed)")
    .argument("[ref...]")
    .action((refs: string[] | undefined) => resolve({ mode: "auth", action: "status", refs: refs ?? [] }));

  const mcp = program
    .command("mcp")
    .description("MCP servers every profile connects to ($TACK_HOME/mcp.json); keys come from `tack auth set` or a key file")
    .addHelpText("after", `
Examples:
  tack mcp add github --env-credential GITHUB_PERSONAL_ACCESS_TOKEN=GITHUB_TOKEN -- npx -y @modelcontextprotocol/server-github
  tack mcp add docs --url https://example.org/mcp --bearer-credential DOCS_TOKEN
  printf %s "$TOKEN" | tack auth set GITHUB_TOKEN
`);
  mcp
    .command("list", { isDefault: true })
    .description("list MCP servers and whether their keys are available")
    .action(() => resolve({ mode: "mcp", action: "list" }));
  mcp
    .command("add")
    .description("add a server: a command after `--` (stdio) or --url (streamable HTTP)")
    .argument("<name>", "the server name; its tools become mcp__<name>__<tool>")
    .argument("[command...]", "the command and its arguments, after `--`")
    .option("--url <endpoint>", "a streamable HTTP endpoint")
    .option("--env <NAME=VALUE>", "environment variable for the command (repeatable)", collect)
    .option("--env-credential <NAME=REF>", "environment variable read from a stored credential (repeatable)", collect)
    .option("--env-file <NAME=PATH>", "environment variable read from a key file (repeatable)", collect)
    .option("--header <NAME=VALUE>", "HTTP header (repeatable)", collect)
    .option("--header-credential <NAME=REF>", "HTTP header read from a stored credential (repeatable)", collect)
    .option("--header-file <NAME=PATH>", "HTTP header read from a key file (repeatable)", collect)
    .option("--bearer-credential <REF>", "Authorization: Bearer <stored credential>")
    .option("--bearer-file <PATH>", "Authorization: Bearer <key file contents>")
    .option("--cwd <dir>", "working directory of the command (absolute or ~/)")
    .option("--timeout <ms>", "per tool call timeout in milliseconds")
    .action((name: string, command: string[], options: AddOptions) => {
      try {
        resolve({ mode: "mcp", action: "add", name, server: serverFromArgs(name, command, options) });
      } catch (error) {
        throw new InvalidArgumentError(error instanceof Error ? error.message : String(error));
      }
    });
  for (const [action, description] of [["remove", "remove a server"], ["enable", "connect a disabled server again"], ["disable", "keep a server but do not connect it"]] as const) {
    mcp.command(action).description(description).argument("<name>").action((name: string) => resolve({ mode: "mcp", action, name }));
  }
  mcp
    .command("serve")
    .description("serve Tack itself as an MCP server on stdio: sessions, tasks, answers, jobs and tools of the running `tack web`, and molab Plans")
    .option("--url <origin>", "the `tack web` origin (default: TACK_WEB_URL, the saved login, else a running one of this home)")
    .addHelpText("after", `
Add it to another agent, e.g. Claude Code:  claude mcp add tack -- tack mcp serve
The lab_plan_* tools work on the molab workspace enclosing the directory the server starts in.
`)
    .action((options: { url?: string }) => resolve({ mode: "serve", ...(options.url !== undefined && { url: options.url }) }));

  program
    .command("doctor")
    .description("report runtime, home, and profile state")
    .option("--profile <name>", "profile to check", selectProfile)
    .option("--dump-config", "print the composed profile configuration and exit")
    .option("--tools", "list the tools registered on the profile's host plane (boots without its app) and exit")
    .action((options: { profile?: string; dumpConfig?: boolean; tools?: boolean }) => {
      resolve({
        mode: "doctor",
        profile: options.profile ?? DEFAULT_RUN_PROFILE,
        dumpConfig: options.dumpConfig === true,
        tools: options.tools === true,
      });
    });

  program
    .command("check")
    .description("check that each agent answers: main, codex[/<model>], claude-code[/<model>], <provider>/<model>")
    .argument("[targets...]", "what to check (default: the profile's model and every subagent provider it mounts)")
    .option("--profile <name>", `profile whose model and subagent rows are checked (default: ${DEFAULT_WEB_PROFILE})`, selectProfile)
    .option("--json", "machine-readable output")
    .option("--timeout <seconds>", "per check (default 120)", (value) => {
      const seconds = Number(value);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new InvalidArgumentError("--timeout needs a positive number of seconds");
      return seconds;
    })
    .action((targets: string[], options: { profile?: string; json?: boolean; timeout?: number }) => {
      resolve({ mode: "check", profile: options.profile ?? DEFAULT_WEB_PROFILE, targets, json: options.json === true, timeoutMs: (options.timeout ?? 120) * 1000 });
    });

  registerAgentCommands(program, resolve);

  const plugin = program
    .command("plugin")
    .description("install, remove, enable, disable, and list a profile's plugins")
    .addHelpText("after", `\nPlugins go into one profile (default: ${DEFAULT_RUN_PROFILE}); pass --profile supervise for delegated execution.\n`);
  const pluginAction = (action: PluginAction, args: string, description: string) =>
    plugin
      .command(action)
      .description(description)
      .argument(args)
      .option("--profile <name>", `Tack profile to manage (default: ${DEFAULT_RUN_PROFILE})`, selectProfile)
      .action((names: string[] | undefined, options: { profile?: string }) => {
        resolve({ mode: "plugin", action, profile: options.profile ?? DEFAULT_RUN_PROFILE, names: names ?? [] });
      });
  pluginAction("add", "<spec...>", "install plugin packages (registry names, tarballs, or paths)");
  pluginAction("remove", "<name...>", "uninstall plugin packages");
  pluginAction("enable", "<name...>", "enable installed bundles");
  pluginAction("disable", "<name...>", "disable installed bundles without uninstalling them");
  plugin
    .command("list")
    .description("list installed plugins")
    .option("--profile <name>", `Tack profile to list (default: ${DEFAULT_RUN_PROFILE})`, selectProfile)
    .action((options: { profile?: string }) => {
      resolve({ mode: "plugin", action: "list", profile: options.profile ?? DEFAULT_RUN_PROFILE, names: [] });
    });

  // Plugin commands: everything after the name is the plugin's, help included.
  for (const entry of commands) {
    program
      .command(entry.name)
      .description(`${entry.description || "plugin command"} [${entry.packageName}]`)
      .helpOption(false)
      .allowUnknownOption()
      .allowExcessArguments()
      .passThroughOptions()
      .argument("[args...]", `arguments for ${entry.packageName} (see: tack ${entry.name} --help)`)
      .action((args: string[]) => resolve({ mode: "command", name: entry.name, args }));
  }

  return program;
}

/** Tack's own command names; a plugin cannot take one. */
export function coreCommandNames(): string[] {
  return [...buildProgram(() => {}).commands.map((command) => command.name()), "help"];
}

interface RunOptions {
  profile?: string; patch?: string[]; model?: string; json?: boolean; sessionId?: string; attach?: boolean; url?: string;
  workspace?: string; createWorkspace?: boolean; mode?: string; plan?: boolean; permission?: string; title?: string;
  route?: "agent" | "browser"; wait?: number;
}

const flagName = (key: string): string => `--${key.replace(/[A-Z]/gu, (letter) => `-${letter.toLowerCase()}`)}`;

/** `tack run --attach`: the same task, started on a running `tack web` instead of a local runtime. */
function attachRun(args: string[], options: RunOptions): AgentInvocation {
  const local = (["profile", "patch"] as const).filter((key) => options[key] !== undefined);
  if (local.length > 0) throw new AgentCommandError("agent/attach-local-flag", `${local.map(flagName).join(", ")} applies to a local run, not --attach`);
  if (args[0]?.startsWith("-") && args[0] !== "-") throw new AgentCommandError("agent/attach-option", `unknown option for --attach: ${args[0]}`);
  if (args.length > 1 && args.includes("-")) throw new AgentCommandError("agent/task-invalid", "`-` must be the only task argument");
  const prompt = args.join(" ");
  if (!prompt.trim()) throw new AgentCommandError("agent/task-invalid", 'a task is required, for example: tack run --attach "run the tests"');
  const common = { mode: "agent" as const, action: "run" as const, prompt, json: options.json === true,
    ...(options.url !== undefined && { url: options.url }), ...(options.wait !== undefined && { wait: options.wait }) };
  if (options.sessionId !== undefined) {
    const fresh = (["workspace", "createWorkspace", "mode", "permission", "model", "title"] as const).filter((key) => options[key] !== undefined);
    if (fresh.length > 0) throw new AgentCommandError("agent/attach-continue", `${fresh.map(flagName).join(", ")} applies only to a new task, not --session-id`);
    if (!options.sessionId.trim()) throw new AgentCommandError("agent/session-invalid", "--session-id requires a non-empty session id");
    return { ...common, sessionId: options.sessionId, body: { ...(options.plan && { planMode: true }), ...(options.route !== undefined && { route: options.route }) } };
  }
  return { ...common, body: {
    ...(options.workspace !== undefined && { workspace: options.workspace }), ...(options.createWorkspace && { createWorkspace: true }),
    ...(options.mode !== undefined && { mode: options.mode }), ...(options.plan && { planMode: true }),
    ...(options.permission !== undefined && { permissionPreset: options.permission }),
    ...(options.model !== undefined && { model: parseModel(options.model) }), ...(options.title !== undefined && { title: options.title }),
    ...(options.route !== undefined && { route: options.route }),
  } };
}

/** Convert an agent usage error into commander's own argument error. */
function usage<T>(parse: (value: string) => T): (value: string) => T {
  return (value) => {
    try { return parse(value); }
    catch (error) { throw new InvalidArgumentError(error instanceof AgentCommandError ? error.message : String(error)); }
  };
}

const cursor = usage((value: string) => {
  if (!/^-?\d+$/u.test(value)) throw new AgentCommandError("agent/cursor-invalid", "--after takes an integer cursor");
  return Number(value);
});

/** `tack agent ...`: one subcommand per `attach` Remote method, plus `login`; tasks start with `tack run --attach`. */
function registerAgentCommands(program: Command, resolve: (invocation: Invocation) => void): void {
  const agent = program
    .command("agent")
    .description("drive a running `tack web` from a coding agent (JSON output)")
    .option("--url <origin>", "the `tack web` origin (default: the last login, or TACK_WEB_URL)")
    .addHelpText("after", "\nA running `tack web` of this home is found without a login; for another, log in once with the\nlaunch link it prints. Start tasks with `tack run --attach` and follow them here: plan reviews,\nquestions and tool approvals wait for `tack agent answer` until routed to the browser.\n\nExit codes: 0 done, 1 failed, 2 bad request, 3 waiting or still running, 4 not found,\n5 no `tack web` / not logged in / not served, 6 conflict. Failures print {\"error\":{...}}.\n");
  const base = () => {
    const url = (agent.opts() as { url?: string }).url;
    return { mode: "agent" as const, ...(url !== undefined && { url }) };
  };
  const seconds = usage(parseSeconds);
  agent.command("login").description("exchange the launch link `tack web` printed for an owner login").argument("<launch-url>")
    .action((launchUrl: string) => resolve({ ...base(), action: "login", launchUrl }));
  agent.command("catalog").description("list workspaces, modes, permission presets and models")
    .action(() => resolve({ ...base(), action: "catalog" }));
  agent.command("status").description("read a session's state, interactions and condensed log").argument("<session>")
    .option("--after <cursor>", "only entries after this cursor", cursor)
    .action((sessionId: string, options: { after?: number }) => resolve({ ...base(), action: "status", sessionId, ...(options.after !== undefined && { after: options.after }) }));
  agent.command("wait").description("wait for an interaction or the end of a turn").argument("<session>")
    .option("--after <cursor>", "only entries after this cursor", cursor)
    .option("--timeout <seconds>", "how long to wait (default 60, at most 120)", seconds)
    .action((sessionId: string, options: { after?: number; timeout?: number }) =>
      resolve({ ...base(), action: "wait", sessionId, timeout: options.timeout ?? 60, ...(options.after !== undefined && { after: options.after }) }));
  agent.command("send").description("send a follow-up message; `-` reads it from stdin").argument("<session>").argument("<message>")
    .option("--steer", "join the running turn at its next step instead of queueing")
    .option("--wait <seconds>", "then wait up to this long (at most 120) for an interaction or the end of the turn", seconds)
    .action((sessionId: string, text: string, options: { steer?: boolean; wait?: number }) =>
      resolve({ ...base(), action: "send", sessionId, text, delivery: options.steer ? "steer" : "queue", ...(options.wait !== undefined && { wait: options.wait }) }));
  agent.command("answer").description("answer a plan review, question or tool approval").argument("<session>").argument("<interaction>")
    .option("--option <label>", "choose an option (repeat for multi-select)", collect)
    .option("--custom <text>", "free text, e.g. feedback that keeps planning")
    .option("--answers <json>", "a full answers batch for several questions")
    .option("--allow", "allow a tool approval once")
    .option("--reject", "reject a tool approval")
    .action((sessionId: string, interactionId: string, options: { option?: string[]; custom?: string; answers?: string; allow?: boolean; reject?: boolean }, command: Command) => {
      try { resolve({ ...base(), action: "answer", sessionId, interactionId, body: answerBody(options) }); }
      catch (error) { command.error(`error: ${error instanceof Error ? error.message : String(error)}`, { code: "tack.agent.answer" }); }
    });
  agent.command("plan").description("turn plan mode on or off").argument("<session>").argument("<state>", "on or off")
    .action((sessionId: string, state: string, _options: unknown, command: Command) => {
      if (state !== "on" && state !== "off") command.error("error: plan takes on or off", { code: "tack.agent.plan" });
      resolve({ ...base(), action: "plan", sessionId, active: state === "on" });
    });
  agent.command("route").description("who answers interactions: agent or browser").argument("<session>").argument("<who>")
    .action((sessionId: string, who: string, _options: unknown, command: Command) => {
      if (who !== "agent" && who !== "browser") command.error("error: route is agent or browser", { code: "tack.agent.route" });
      resolve({ ...base(), action: "route", sessionId, route: who as "agent" | "browser" });
    });
  agent.command("stop").description("stop a session's running turn").argument("<session>")
    .action((sessionId: string) => resolve({ ...base(), action: "stop", sessionId }));
  agent.command("schema").description("every attach method with the JSON Schema of its request, and the error codes")
    .action(() => resolve({ ...base(), action: "schema" }));
  agent.command("sessions").description("list sessions, newest first")
    .option("--workspace <id|dir>", "only sessions working in this workspace")
    .option("--query <text>", "only titles containing this text")
    .option("--waiting", "only sessions with interactions held for the caller")
    .option("--live", "only sessions loaded in the host")
    .option("--subagents", "include subagent sessions")
    .option("--limit <n>", "page size (default 50, at most 200)", count)
    .option("--offset <n>", "skip this many (from nextOffset)", count)
    .action((options: { workspace?: string; query?: string; waiting?: boolean; live?: boolean; subagents?: boolean; limit?: number; offset?: number }, command: Command) => {
      if (options.waiting && options.live) command.error("error: --waiting and --live exclude each other", { code: "tack.agent.sessions" });
      resolve({ ...base(), action: "sessions", query: {
        ...(options.workspace !== undefined && { workspace: options.workspace }), ...(options.query !== undefined && { query: options.query }),
        ...(options.waiting && { status: "waiting" }), ...(options.live && { status: "live" }), ...(options.subagents && { includeSubagents: true }),
        ...(options.limit !== undefined && { limit: options.limit }), ...(options.offset !== undefined && { offset: options.offset }) } });
    });
  agent.command("jobs").description("the background jobs a session owns").argument("<session>")
    .action((sessionId: string) => resolve({ ...base(), action: "jobs", sessionId }));
  agent.command("tools").description("the tools a session's agent sees, with their argument schemas").argument("<session>")
    .action((sessionId: string) => resolve({ ...base(), action: "tools", sessionId }));
  agent.command("invoke").description("run one of a session's tools as its agent; arguments as JSON (`-` reads stdin)").argument("<session>").argument("<tool>").argument("[arguments]", "a JSON object", "{}")
    .action((sessionId: string, tool: string, args: string) => resolve({ ...base(), action: "invoke", sessionId, tool, arguments: args }));
}

/** A non-negative whole number option. */
function count(value: string): number {
  if (!/^\d+$/u.test(value)) throw new InvalidArgumentError("takes a whole number");
  return Number(value);
}

/** Tack's own help text, listing the plugin commands too. */
export function helpText(commands: readonly CommandEntry[] = []): string {
  return buildProgram(() => {}, commands).helpInformation();
}

/**
 * Parse argv into one invocation.
 * @param argv - arguments after the Node binary and script.
 * @returns the invocation.
 * @throws {CommanderError} for usage errors, and for `-h`/`--help` at the top level
 * (exit code 0, `code: "commander.helpDisplayed"`) after the help was written.
 */
export function parseTackArgs(argv: readonly string[], commands: readonly CommandEntry[] = []): Invocation {
  let resolved: Invocation | undefined;
  const program = buildProgram((invocation) => {
    resolved = invocation;
  }, commands);
  program.parse([...argv], { from: "user" });
  if (resolved === undefined) throw new CommanderError(1, "tack.unresolved", "tack: no invocation resolved");
  return resolved;
}
