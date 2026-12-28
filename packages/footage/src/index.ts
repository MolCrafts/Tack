/**
 * `tack-footage`: who called what, when and for how long. It hears DSH's own
 * events (every tool call, every subagent) and what Tack's plugins report of
 * their insides (`report` in @tack/devkit: commands, file changes, autodev's
 * items), writes all of it to one SQLite file (./store.ts), and answers the
 * Footage panel (./views.ts). It only listens: a fault here never reaches the
 * work.
 */
import { join } from "node:path";
import { carrierKeyOf } from "@deepseek-ai/dsh-scope";
import { type Activity, follow, type Outcome, resolveTackHome } from "@tack/devkit";
import { z } from "zod";
import { Footage } from "./store.js";
import { FOOTAGE_API, footageRequest } from "./web.js";

export const name = "tack-footage";

/** What is heard is written this often, together. */
const WRITE_MS = 250;
/** What is too old is removed this often, however little is recorded; opening the file and every 20 000 calls do it too. */
const PRUNE_MS = 3600_000;

export { Footage, type Row } from "./store.js";
export { FOOTAGE_API, footageRequest } from "./web.js";

const Config = z
  .object({
    /** The file gets no bigger than this; the oldest rows go first. */
    maxMb: z.number().min(1).default(50),
    /** Rows older than this go. */
    days: z.number().min(1).default(7),
  })
  .strict();

/** `$TACK_HOME/footage.db`. */
export const footagePath = (): string => join(resolveTackHome(), "footage.db");

interface ToolExecution {
  callId: unknown;
  name: string;
  agent?: { session: { id: unknown } };
  parent?: unknown;
}

interface SubagentInfo {
  id: unknown;
  provider: string;
  stopReason?: string;
}

interface Context {
  on(event: "tools/pre-execute", listener: (execution: ToolExecution, next: () => unknown) => unknown): () => void;
  on(event: "tools/result", listener: (execution: ToolExecution, result: { isError?: boolean }) => void): () => void;
  on(event: "subagent/start" | "subagent/end", listener: (info: SubagentInfo) => void): () => void;
  get(name: string): unknown;
  effect(execute: () => () => unknown, label?: string): unknown;
  inject(names: ["connection"], callback: (ctx: Context & { connection: { fetch: { register(route: { path: string; methods: "GET"[]; requestBody: "buffered"; fetch(request: Request): Promise<Response> }): () => unknown } } }) => void): unknown;
  logger: { warn(message: string): void };
}

/** Whose a tool is, by its name: Tack's plugins prefix theirs, an MCP tool names its server. */
export function pluginOf(tool: string): string {
  const mcp = /^mcp__(.+?)__/.exec(tool);
  if (mcp !== null) return mcp[1]!;
  const own = /^(compute|lab|autodev|superagent|molplot|taskforge|molab)_/.exec(tool)?.[1];
  return own === undefined ? "DSH" : own === "molab" ? "research" : own;
}

const stopped = (reason: string | undefined): Outcome => (reason === "completed" ? "ok" : reason === "aborted" || reason === "cancelled" ? "cancelled" : "failed");

export function apply(ctx: Context, rawConfig: unknown): void {
  const config = Config.parse(rawConfig ?? {});
  let opened: Promise<Footage | undefined> | undefined;
  let footage: Footage | undefined;
  let heard: Activity[] = [];
  let timer: NodeJS.Timeout | undefined;
  let faults = 0;
  const complain = (error: unknown): void => {
    if ((faults += 1) <= 3) ctx.logger.warn(`tack-footage: not everything is recorded: ${error instanceof Error ? error.message : String(error)}`);
  };
  /** Opened by the first thing to record or show: a command that only prints a configuration leaves no file. */
  const open = (): Promise<Footage | undefined> =>
    (opened ??= Footage.open(footagePath(), { bytes: config.maxMb * 2 ** 20, days: config.days }).then(
      (file) => (footage = file),
      (error: unknown) => {
        ctx.logger.warn(`tack-footage: nothing is recorded: ${error instanceof Error ? error.message : String(error)} (it needs Node 22.13 or later)`);
        return undefined;
      },
    ));
  const write = async (): Promise<Footage | undefined> => {
    clearTimeout(timer);
    timer = undefined;
    const file = await open();
    const reports = heard;
    heard = [];
    if (file === undefined || reports.length === 0) return file;
    try {
      const fault = file.recordAll(reports);
      if (fault !== undefined) complain(fault);
    } catch (error) {
      complain(error);
    }
    return file;
  };
  const hear = (said: Activity): void => {
    // Its time is now, not when it is written.
    heard.push({ ...said, at: said.at ?? Date.now() });
    timer ??= setTimeout(() => void write(), WRITE_MS);
  };
  ctx.effect(() => {
    const leave = follow(hear);
    const pruning = setInterval(() => {
      try {
        footage?.prune();
      } catch (error) {
        complain(error);
      }
    }, PRUNE_MS);
    pruning.unref();
    return async () => {
      clearInterval(pruning);
      leave();
      if (heard.length > 0) await write();
      await opened;
      footage?.close();
      footage = undefined;
    };
  }, "tack-footage: record");

  /** Calls going on that start subagents, by the agent that made them. */
  const delegating = new Map<string, string[]>();
  const told = (execution: ToolExecution): Activity => {
    const agent = execution.agent === undefined ? undefined : String(execution.agent.session.id);
    const parent = (execution.parent as { callId?: unknown } | undefined)?.callId;
    return {
      id: `${agent ?? ""}/${String(execution.callId)}`,
      kind: "tool",
      name: execution.name,
      plugin: pluginOf(execution.name),
      ...(agent !== undefined && { agent }),
      ...(parent !== undefined && { parent: `${agent ?? ""}/${String(parent)}` }),
    };
  };
  ctx.on("tools/pre-execute", (execution, next) => {
    const said = told(execution);
    hear(said);
    if (said.agent !== undefined && /subagent|spawn/.test(execution.name)) delegating.set(said.agent, [...(delegating.get(said.agent) ?? []), said.id]);
    return next();
  });
  ctx.on("tools/result", (execution, result) => {
    const said = told(execution);
    hear({ ...said, outcome: result.isError === true ? "failed" : "ok" });
    const others = delegating.get(said.agent ?? "")?.filter((id) => id !== said.id);
    if (others?.length === 0) delegating.delete(said.agent!);
    else if (others !== undefined) delegating.set(said.agent!, others);
  });
  ctx.on("subagent/start", function (this: unknown, info: SubagentInfo) {
    // The event is sent in the scope of the agent that asked for the subagent.
    const by = (carrierKeyOf(this) as ToolExecution["agent"])?.session.id;
    const agent = by === undefined ? undefined : String(by);
    const parent = agent === undefined ? undefined : (delegating.get(agent)?.shift() ?? agent);
    hear({ id: String(info.id), kind: "agent", name: info.provider, plugin: info.provider, ...(parent !== undefined && { parent }), rough: true });
  });
  ctx.on("subagent/end", (info) => hear({ id: String(info.id), kind: "agent", outcome: stopped(info.stopReason), rough: true }));

  ctx.inject(["connection"], (c) => {
    const installed = (): string[] => {
      try {
        const tools = ctx.get("tools") as { schemas(scope?: unknown): { name: string }[] } | undefined;
        return [...new Set((tools?.schemas() ?? []).map((tool) => pluginOf(tool.name)))];
      } catch {
        return [];
      }
    };
    c.effect(() => c.connection.fetch.register({ path: FOOTAGE_API, methods: ["GET"], requestBody: "buffered", fetch: async (request) => footageRequest(await write(), request, installed) }), "tack-footage: API");
  });
}
