/**
 * `tack taskforge`: run and inspect taskforge batches, and call the flow's stage
 * commands. Declared in package.json (`tack.commands.taskforge`); Tack runs
 * `run(argv, context)` in its own process with everything after the name.
 * The commands are listed in USAGE.
 */
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { connectWeb, defaultWebClientDeps, type WebClientDeps, webApi } from "@tack/devkit";
import type { ItemState } from "./batch/runner.js";
import { loadConfig } from "./shared/config.js";
import { taskStatus } from "./author/tools.js";
import { exportTaskAtif } from "./grade/index.js";
import { FlowError } from "./flow/files.js";
import { intakeFinalize, intakePrepare } from "./flow/intake.js";
import { briefFinalize, briefPrepare } from "./flow/brief.js";
import { authorFinalize, authorPrepare } from "./flow/author.js";
import { adjudicate, blindDecide, blindPrepare, blindRecord, blindResolveReview, blindServiceReady } from "./flow/blind.js";
import { experienceFinalize, experienceInterviewReady, experiencePrepare } from "./flow/experience.js";
import { reconstructFinalize, reconstructInterviewReady, reconstructPrepare } from "./flow/reconstruct.js";
import { freezePrepare, packTrajectories, publishFinalize, publishFreeze, publishPrepare } from "./flow/publish.js";
import { reopenInquiry, researchAction, researchEvent, researchHelp, researchStatus } from "./flow/research.js";
import { printed, printedInOrder } from "./flow/json.js";

/** What Tack passes a plugin command (see Tack's plugin-commands.ts). */
export interface CommandContext {
  home: string;
  out(text: string): void;
  err(text: string): void;
}

const USAGE = [
  "  Batches run in `tack web` (started when none answers); each item is a session there:",
  "  tack taskforge batch run <manifest.json>            start or resume a batch; prints each item's session",
  "  tack taskforge batch status [<batch dir>]          one line per item (every batch without a dir)",
  "  tack taskforge batch reply <batch dir> <item> <text> [--decision <id>]",
  "  tack taskforge batch cancel <batch dir> <item>     stop one item for good",
  "  tack taskforge batch stop <batch dir>              stop the batch (it does not resume)",
  "  tack taskforge task status <task dir>              a task's status (Stage01, current package and rounds, delivery, jobs, decisions)",
  "  tack taskforge pack <task dir>                     archive reviewed ATIF, scores and sealed submissions (requires zip)",
  "  tack taskforge atif <task dir>                     export and validate every trajectory of a task",
  "  tack taskforge flow <stage> <action> --task-dir <task> ...  a flow stage command (intake, brief, author, blind, experience, reconstruct, publish)",
  "  tack taskforge flow research <task> <action> [JSON file]    the live inquiry",
].join("\n");

const consoleContext: CommandContext = { home: "", out: (text) => void process.stdout.write(text), err: (text) => void process.stderr.write(text) };

let clientDeps: Partial<WebClientDeps> = {};
/** Tests replace how the command reaches tack web. */
export function setWebClientDeps(deps: Partial<WebClientDeps>): void {
  clientDeps = deps;
}

/** `tack taskforge ...`; returns the exit code. */
export async function run(argv: string[], context: CommandContext = consoleContext): Promise<number> {
  try {
    return await dispatch(argv, context);
  } catch (error) {
    context.err(`${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  }
}

const API = "/api/tack/taskforge";

function itemLine(item: ItemState, batch?: string): string {
  return `${batch !== undefined ? `${batch}/` : ""}${item.id}\t${item.status}\tturns=${item.turns}\tsession=${item.dshSessionId ?? "-"}\t${item.lastTurn?.at ?? ""}${item.note ? `\t${item.note}` : ""}`;
}

/** `batch ...`: a client of the batches in tack web. */
async function batch(sub: string | undefined, rest: string[], context: CommandContext, print: (text: string) => void): Promise<number> {
  const deps = { ...defaultWebClientDeps(), ...clientDeps };
  const connect = () => connectWeb(context, deps, { probe: `${API}?waiting=1`, plugin: "@tack/taskforge", start: true, cwd: deps.cwd });
  if (sub === "run" && rest[0] !== undefined) {
    const connection = await connect();
    const reply = await webApi(deps, connection, API, { body: { action: "run", manifestPath: resolve(rest[0]) } });
    const view = reply.batch as { name: string; dir: string; items: ItemState[] };
    print(`batch ${view.name} runs in tack web (${connection.origin}); state in ${view.dir}`);
    print("each item opens its own session as it starts; follow them with `tack taskforge batch status " + view.dir + "` or in the browser");
    for (const item of view.items) print(itemLine(item));
    return 0;
  }
  if (sub === "status") {
    const connection = await connect();
    const reply = await webApi(deps, connection, API);
    const wanted = rest[0] === undefined ? undefined : resolve(rest[0]);
    const batches = (reply.batches as { name: string; dir: string; running: boolean; items: ItemState[] }[]).filter((view) => wanted === undefined || view.dir === wanted);
    if (wanted !== undefined && batches.length === 0) throw new Error(`tack web runs no batch in ${wanted}`);
    for (const view of batches) {
      if (wanted === undefined) print(`# ${view.name} ${view.running ? "running" : "stopped"} ${view.dir}`);
      for (const item of view.items) print(itemLine(item));
    }
    return 0;
  }
  if (sub === "reply" && rest.length >= 3) {
    const [dir, item, ...words] = rest;
    const decisionIndex = words.indexOf("--decision");
    const decision = decisionIndex >= 0 ? words[decisionIndex + 1] : undefined;
    const text = words.filter((_, index) => index !== decisionIndex && index !== decisionIndex + 1).join(" ");
    await webApi(deps, await connect(), API, { body: { action: "reply", dir: resolve(dir!), item, text, ...(decision !== undefined && { decision }) } });
    print(`queued for ${item}`);
    return 0;
  }
  if (sub === "cancel" && rest.length === 2) {
    const reply = await webApi(deps, await connect(), API, { body: { action: "cancel", dir: resolve(rest[0]!), item: rest[1] } });
    print(reply.cancelled === true ? `cancelled ${rest[1]}` : `${rest[1]} is not running`);
    return 0;
  }
  if (sub === "stop" && rest[0] !== undefined) {
    const reply = await webApi(deps, await connect(), API, { body: { action: "stop", dir: resolve(rest[0]) } });
    print(reply.stopped === true ? "stopped" : "the batch was not running");
    return 0;
  }
  context.err(`usage:\n${USAGE}\n`);
  return 2;
}

async function dispatch(argv: string[], context: CommandContext): Promise<number> {
  const print = (text: string): void => context.out(`${text}\n`);
  const usage = (): number => {
    context.err(`usage:\n${USAGE}\n`);
    return 2;
  };
  if (argv.length === 0 || argv[0] === "--help" || argv[0] === "-h" || argv[0] === "help") {
    print(`usage:\n${USAGE}`);
    return 0;
  }
  const [command, sub, ...rest] = argv;
  if (command === "batch") return batch(sub, rest, context, print);
  if (command === "task" && sub === "status" && rest[0] !== undefined) {
    print(JSON.stringify(taskStatus(loadConfig(), resolve(rest[0])), null, 2));
    return 0;
  }
  if (command === "pack" && sub !== undefined && !rest.length) {
    print(JSON.stringify(packTrajectories(resolve(sub)), null, 2));
    return 0;
  }
  if (command === "atif" && sub !== undefined) {
    print(JSON.stringify(await exportTaskAtif(loadConfig(), resolve(sub)), null, 2));
    return 0;
  }
  if (command === "flow" && sub === "research" && rest[0] !== undefined && rest[1] !== undefined) {
    // Live inquiry: research <task> <action> [JSON file | read-only arguments]; output in record order.
    const [task, action, ...args] = rest;
    try {
      let result: unknown;
      if (action === "help" || action === "-h" || action === "--help") result = researchHelp(args[0]);
      else if (action === "status") result = researchStatus(task!, args[0]);
      else if (action === "event") {
        if (args.length < 2 || args.length > 3) throw new FlowError("usage: research event STAGE EVENT_NUMBER [RUN_ID]");
        result = researchEvent(task!, args[0]!, args[1]!, args[2]);
      } else {
        if (args[0] === undefined) throw new FlowError(`research ${action!} needs one JSON file`);
        let payload: unknown;
        try {
          payload = JSON.parse(readFileSync(args[0], "utf8"));
        } catch (error) {
          throw new FlowError(`cannot read ${args[0]}: ${error instanceof Error ? error.message : String(error)}`);
        }
        result = action === "reopen" ? reopenInquiry(task!, payload) : researchAction(task!, action!, payload);
      }
      print(printedInOrder(result));
      return 0;
    } catch (error) {
      if (!(error instanceof FlowError)) throw error;
      print(printedInOrder({ error: error.message }));
      return 2;
    }
  }
  if (command === "flow" && sub !== undefined) {
    // Stage commands of the flow, for stage-by-stage checks: JSON out, exit 2 with ready=false on refusal.
    const [action, ...args] = rest;
    const option = (name: string): string => {
      const index = args.indexOf(name);
      if (index < 0 || args[index + 1] === undefined) throw new FlowError(`${name} is required`);
      return args[index + 1]!;
    };
    const optional = (name: string): string | undefined => (args.includes(name) ? option(name) : undefined);
    try {
      let result: unknown;
      if (sub === "intake" && action === "prepare") result = await intakePrepare(JSON.parse(readFileSync(option("--input"), "utf8")));
      else if (sub === "intake" && action === "finalize") result = intakeFinalize(option("--task-dir"), JSON.parse(readFileSync(option("--environment-config"), "utf8")));
      else if (sub === "brief" && action === "prepare") result = briefPrepare(option("--task-dir"));
      else if (sub === "brief" && action === "finalize") result = briefFinalize(option("--task-dir"), option("--brief-json"), option("--brief-md"));
      else if (sub === "author" && action === "prepare") result = authorPrepare(option("--task-dir"));
      else if (sub === "author" && action === "finalize") result = authorFinalize(option("--task-dir"), option("--package-dir"));
      else if (sub === "blind" && action === "prepare") result = blindPrepare(option("--task-dir"));
      else if (sub === "blind" && action === "service-ready") result = blindServiceReady(option("--task-dir"), option("--receipt"));
      else if (sub === "blind" && action === "record") result = blindRecord(option("--task-dir"), option("--result"));
      else if (sub === "blind" && action === "decide") result = blindDecide(option("--task-dir"), option("--decision"));
      else if (sub === "blind" && action === "resolve-review") result = blindResolveReview(option("--task-dir"), option("--review"));
      else if (sub === "blind" && action === "adjudicate") result = adjudicate(option("--task-dir"), option("--review"));
      else if (sub === "experience" && action === "prepare") result = experiencePrepare(option("--task-dir"), optional("--revision"));
      else if (sub === "experience" && action === "interview-ready") result = experienceInterviewReady(option("--task-dir"), option("--plan"), optional("--revision"));
      else if (sub === "experience" && action === "finalize") result = experienceFinalize(option("--task-dir"), option("--card"), optional("--revision"));
      else if (sub === "reconstruct" && action === "prepare") result = reconstructPrepare(option("--task-dir"));
      else if (sub === "reconstruct" && action === "interview-ready") result = reconstructInterviewReady(option("--task-dir"), option("--plan"));
      else if (sub === "reconstruct" && action === "finalize") result = reconstructFinalize(option("--task-dir"), option("--package-dir"), option("--design"));
      else if (sub === "publish" && action === "prepare") result = publishPrepare(option("--task-dir"), option("--output-dir"));
      else if (sub === "publish" && action === "freeze-prepare") result = freezePrepare(option("--task-dir"), option("--output-dir"));
      else if (sub === "publish" && action === "finalize") result = publishFinalize(option("--task-dir"), option("--package-dir"), option("--output-dir"));
      else if (sub === "publish" && action === "freeze") result = publishFreeze(option("--task-dir"), option("--package-dir"), option("--output-dir"));
      else return usage();
      print(printed(result));
      return 0;
    } catch (error) {
      if (!(error instanceof FlowError)) throw error;
      print(printedInOrder({ ready: false, error: error.message }));
      return 2;
    }
  }
  return usage();
}
