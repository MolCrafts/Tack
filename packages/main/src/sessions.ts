/**
 * DSH session ↔ native session (Codex thread, Claude Code session). One live
 * native session per DSH session, with its own MCP bridge of DSH tools. The
 * binding is written to `stateDir/sessions.json`, so after a restart the next
 * step resumes the same native session (Codex `thread/resume`, Claude Code
 * `resume`). Switching the engine starts a new native session (the adapter
 * hands it the conversation so far); switching the model resumes the same one.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { reportNative } from "@tack/devkit";
import { startBridge, type Harness, type HarnessEvent, type Permissions, type Session, type ToolBridge, type ToolDefinition } from "@tack/harness";

export type Engine = "codex" | "claude-code";

interface Binding {
  engine: Engine;
  nativeId: string;
  model?: string;
}

interface Live {
  binding: Binding;
  effort?: string;
  session: Session;
  bridge?: ToolBridge;
}

export interface Bound {
  session: Session;
  /** A new native session with no memory of the DSH conversation. */
  fresh: boolean;
  /** A one-off request with no DSH session (closed after the step). */
  ephemeral: boolean;
  key?: string;
}

export interface SessionsDeps {
  stateDir: string;
  harnesses: Record<Engine, Harness>;
  /** The engines' sandbox level (resolved once, e.g. after probing the sandbox). */
  permissions(): Promise<Permissions>;
  /** The DSH session's working directory. */
  cwd(dshSessionId: string): string;
  /** DSH's tools for this session, as the bridge serves them; undefined: no bridge. */
  tools?(dshSessionId: string): readonly ToolDefinition[];
  warn?(message: string): void;
}

export interface BindRequest {
  dshSessionId?: string;
  engine: Engine;
  model?: string;
  effort?: string;
  instructions: string;
}

/** A session whose listeners also hear the bridge's DSH tool calls. */
function withBridgeEvents(session: Session, listeners: Set<(event: HarnessEvent) => void>): Session {
  return new Proxy(session, {
    get(target, property, receiver) {
      if (property === "on") {
        return (listener: (event: HarnessEvent) => void) => {
          const off = target.on(listener);
          listeners.add(listener);
          return () => {
            off();
            listeners.delete(listener);
          };
        };
      }
      const value: unknown = Reflect.get(target, property, receiver);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

export class HarnessSessions {
  private readonly live = new Map<string, Live>();
  /** The latest open or close of each session; the next one waits for it. */
  private readonly busy = new Map<string, Promise<unknown>>();
  private bindings: Record<string, Binding>;
  private readonly file: string;

  constructor(private readonly deps: SessionsDeps) {
    mkdirSync(deps.stateDir, { recursive: true });
    this.file = join(deps.stateDir, "sessions.json");
    this.bindings = existsSync(this.file) ? (JSON.parse(readFileSync(this.file, "utf8")) as Record<string, Binding>) : {};
  }

  /** The native session for this step (opened, resumed, or switched as needed). */
  async bind(request: BindRequest): Promise<Bound> {
    if (request.dshSessionId === undefined) {
      const session = await this.deps.harnesses[request.engine].start(await this.spec(request, tmpdir(), undefined, join(this.deps.stateDir, "records", "ephemeral")));
      return { session, fresh: true, ephemeral: true };
    }
    const key = request.dshSessionId;
    return this.inOrder(key, () => this.open(key, request));
  }

  /**
   * The DSH session's agent is gone: stop its engine and bridge. The binding
   * stays, so a session that takes another step resumes the same native one.
   */
  async end(dshSessionId: string): Promise<void> {
    await this.inOrder(dshSessionId, async () => {
      const live = this.live.get(dshSessionId);
      if (live !== undefined) await this.drop(dshSessionId, live);
    });
  }

  /** One job at a time per session: two engines must never hold the same native session. */
  private async inOrder<T>(key: string, job: () => Promise<T>): Promise<T> {
    const run = (this.busy.get(key) ?? Promise.resolve()).then(job);
    const settled = run.catch(() => {});
    this.busy.set(key, settled);
    try {
      return await run;
    } finally {
      if (this.busy.get(key) === settled) this.busy.delete(key);
    }
  }

  private async open(key: string, request: BindRequest): Promise<Bound> {
    const live = this.live.get(key);
    if (live !== undefined && live.binding.engine === request.engine && live.binding.model === request.model && live.effort === request.effort && live.session.status() !== "closed" && live.session.status() !== "failed") {
      return { session: live.session, fresh: false, ephemeral: false, key };
    }
    const stored = live?.binding ?? this.bindings[key];
    if (live !== undefined) await this.drop(key, live);
    const listeners = new Set<(event: HarnessEvent) => void>();
    const bridge = this.deps.tools === undefined ? undefined : await startBridge(() => this.deps.tools!(key));
    bridge?.bind(key, (event) => {
      for (const listener of listeners) listener(event);
    });
    const spec = await this.spec(request, this.deps.cwd(key), bridge?.url, join(this.deps.stateDir, "records", key));
    const harness = this.deps.harnesses[request.engine];
    let native: Session | undefined;
    let fresh = true;
    if (stored !== undefined && stored.engine === request.engine) {
      try {
        native = await harness.resume(stored.nativeId, spec);
        fresh = false;
      } catch (error) {
        this.deps.warn?.(`tack-main: could not resume ${request.engine} session ${stored.nativeId}; starting a new one: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    try {
      native ??= await harness.start(spec);
    } catch (error) {
      await bridge?.close();
      throw error;
    }
    native.on(reportNative(key, request.engine));
    const session = withBridgeEvents(native, listeners);
    const binding: Binding = { engine: request.engine, nativeId: session.id, ...(request.model !== undefined && { model: request.model }) };
    this.live.set(key, { binding, session, ...(request.effort !== undefined && { effort: request.effort }), ...(bridge !== undefined && { bridge }) });
    this.bindings[key] = binding;
    this.save();
    return { session, fresh, ephemeral: false, key };
  }

  private async spec(request: BindRequest, cwd: string, toolsUrl: string | undefined, record: string) {
    const permissions = await this.deps.permissions();
    return {
      cwd,
      ...(request.model !== undefined && { model: request.model }),
      ...(request.effort !== undefined && { effort: request.effort }),
      instructions: request.instructions,
      ...(toolsUrl !== undefined && { toolsUrl }),
      permissions,
      record,
    };
  }

  /** Close a one-off session. */
  async release(bound: Bound): Promise<void> {
    if (bound.ephemeral) await bound.session.close({ force: true }).catch(() => {});
  }

  private async drop(key: string, live: Live): Promise<void> {
    this.live.delete(key);
    await live.session.close({ force: true }).catch((error: unknown) => this.deps.warn?.(`tack-main: closing the ${live.binding.engine} session of ${key}: ${error instanceof Error ? error.message : String(error)}`));
    await live.bridge?.close().catch(() => {});
  }

  private save(): void {
    const temp = `${this.file}.tmp`;
    writeFileSync(temp, `${JSON.stringify(this.bindings, null, 2)}\n`);
    renameSync(temp, this.file);
  }

  async close(): Promise<void> {
    await Promise.all([...new Set([...this.live.keys(), ...this.busy.keys()])].map((key) => this.end(key)));
  }
}
