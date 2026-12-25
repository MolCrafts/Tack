/**
 * The Tack host (spec §3): DSH's plugin system (cordis) without DSH's agent.
 *
 * Plugins load into a cordis context that provides three services:
 *   - `tools`: `register(tool)`, the same call DSH tool plugins make, so a DSH
 *     tool plugin (e.g. `examples/plugin-echo`) loads unchanged;
 *   - `instructions`: `add(text)`, sections of the session's instructions;
 *   - `roles`: `add(role)`, subagent roles the harness creates natively.
 * A session's events reach plugins as the cordis event `harness/event`.
 * `start` picks a harness by id, serves the tools over MCP, and opens it.
 */
import { Context, Service } from "@deepseek-ai/cordis";
import { mkdirSync } from "node:fs";
import { startBridge } from "./bridge.js";
import { ClaudeCodeHarness } from "./claude/harness.js";
import { CodexHarness } from "./codex/harness.js";
import type { Account, Harness, HarnessEvent, HeadlessLaunch, HeadlessSpec, Permissions, RoleSpec, Session, ToolDefinition, Turn } from "./types.js";

class ToolsService extends Service {
  readonly list: ToolDefinition[] = [];
  constructor(ctx: Context) {
    super(ctx, "tools");
  }
  register(tool: ToolDefinition): () => void {
    if (this.list.some((existing) => existing.name === tool.name)) throw new Error(`tool ${tool.name} is already registered`);
    this.list.push(tool);
    return () => {
      const index = this.list.indexOf(tool);
      if (index >= 0) this.list.splice(index, 1);
    };
  }
}

class InstructionsService extends Service {
  readonly sections: string[] = [];
  constructor(ctx: Context) {
    super(ctx, "instructions");
  }
  add(text: string): () => void {
    this.sections.push(text);
    return () => {
      const index = this.sections.indexOf(text);
      if (index >= 0) this.sections.splice(index, 1);
    };
  }
}

class RolesService extends Service {
  readonly list: RoleSpec[] = [];
  constructor(ctx: Context) {
    super(ctx, "roles");
  }
  add(role: RoleSpec): () => void {
    this.list.push(role);
    return () => {
      const index = this.list.indexOf(role);
      if (index >= 0) this.list.splice(index, 1);
    };
  }
}

/**
 * What plugins see of the harness layer (`ctx.harness`): headless launch
 * descriptions for compute jobs, and messages to a live session.
 */
export class HarnessService extends Service {
  constructor(
    ctx: Context,
    private readonly host: Host,
  ) {
    super(ctx, "harness");
  }

  /** The harness ids this host can run. */
  ids(): string[] {
    return this.host.harnessIds();
  }

  headless(harness: string, spec: HeadlessSpec): HeadlessLaunch {
    return this.host.harness(harness).headless(spec);
  }

  /**
   * Queue `text` as the next user message of a live session (after any turn
   * in progress). Returns false when no such session is open in this host;
   * the caller keeps the message and tries again later.
   */
  notify(sessionId: string, text: string): boolean {
    return this.host.notify(sessionId, text);
  }
}

/** A cordis plugin module or function, as DSH plugins export them. */
export type PluginModule = Parameters<Context["plugin"]>[0];

export interface StartOptions {
  harness: string;
  cwd: string;
  record: string;
  model?: string;
  effort?: string;
  permissions?: Permissions;
  env?: Record<string, string>;
  /** Extra instructions placed before the plugins' sections. */
  instructions?: string;
  /** Resume this harness session instead of starting a new one. */
  resume?: string;
  /** The model account; absent: the CLI's own login. */
  account?: Account;
}

export class Host {
  readonly ctx = new Context();
  private readonly toolsService: ToolsService;
  private readonly instructionsService: InstructionsService;
  private readonly rolesService: RolesService;
  private readonly harnesses = new Map<string, Harness>();
  private readonly live = new Map<string, Session>();

  constructor(harnesses: readonly Harness[] = [new CodexHarness(), new ClaudeCodeHarness()]) {
    this.toolsService = new ToolsService(this.ctx);
    this.instructionsService = new InstructionsService(this.ctx);
    this.rolesService = new RolesService(this.ctx);
    new HarnessService(this.ctx, this);
    for (const harness of harnesses) this.harnesses.set(harness.id, harness);
  }

  harnessIds(): string[] {
    return [...this.harnesses.keys()];
  }

  /** Open sessions of this host, by id. */
  sessions(): ReadonlyMap<string, Session> {
    return this.live;
  }

  /** Queue a user message to a live session; false when it is not open here. */
  notify(sessionId: string, text: string): boolean {
    const session = this.live.get(sessionId);
    if (session === undefined || session.status() === "closed" || session.status() === "failed") return false;
    session.send(text).catch(() => undefined);
    return true;
  }

  /** Load a plugin and wait until it has applied. */
  async plugin(plugin: PluginModule, config?: unknown): Promise<void> {
    await this.ctx.plugin(plugin, config as never);
  }

  harness(id: string): Harness {
    const harness = this.harnesses.get(id);
    if (harness === undefined) throw new Error(`no harness ${JSON.stringify(id)}; available: ${[...this.harnesses.keys()].join(", ")}`);
    return harness;
  }

  tools(): readonly ToolDefinition[] {
    return this.toolsService.list;
  }

  instructions(): string {
    return this.instructionsService.sections.join("\n\n");
  }

  roles(): readonly RoleSpec[] {
    return this.rolesService.list;
  }

  async start(options: StartOptions): Promise<Session> {
    const harness = this.harness(options.harness);
    mkdirSync(options.record, { recursive: true });
    const bridge = await startBridge(() => this.toolsService.list);
    const instructions = [options.instructions, this.instructions()].filter((part) => part !== undefined && part !== "").join("\n\n");
    const spec = {
      cwd: options.cwd,
      ...(options.model !== undefined && { model: options.model }),
      ...(options.effort !== undefined && { effort: options.effort }),
      instructions,
      toolsUrl: bridge.url,
      permissions: options.permissions ?? "full",
      roles: [...this.rolesService.list],
      ...(options.env !== undefined && { env: options.env }),
      ...(options.account !== undefined && { account: options.account }),
      record: options.record,
    };
    let session: Session;
    try {
      session = options.resume === undefined ? await harness.start(spec) : await harness.resume(options.resume, spec);
    } catch (error) {
      await bridge.close();
      throw error;
    }
    const emit = (event: HarnessEvent): void => {
      (this.ctx as unknown as { emit(name: string, event: HarnessEvent): void }).emit("harness/event", event);
    };
    const extra = new Set<(event: HarnessEvent) => void>();
    bridge.bind(session.id, (event) => {
      emit(event);
      for (const listener of extra) listener(event);
    });
    session.on(emit);
    const wrapped = wrap(session, extra, async () => {
      this.live.delete(session.id);
      await bridge.close();
    });
    this.live.set(session.id, wrapped);
    return wrapped;
  }
}

/** The session as returned by the host: plugin-tool events reach its listeners, and closing it stops the bridge. */
function wrap(session: Session, bridgeListeners: Set<(event: HarnessEvent) => void>, closeBridge: () => Promise<void>): Session {
  return {
    get id() {
      return session.id;
    },
    harness: session.harness,
    send: (message: string, signal?: AbortSignal): Promise<Turn> => session.send(message, signal),
    interrupt: () => session.interrupt(),
    status: () => session.status(),
    on(listener) {
      const off = session.on(listener);
      bridgeListeners.add(listener);
      return () => {
        bridgeListeners.delete(listener);
        return off();
      };
    },
    async close(options?: { force?: boolean }) {
      try {
        await session.close(options);
      } finally {
        await closeBridge();
      }
    },
  };
}
