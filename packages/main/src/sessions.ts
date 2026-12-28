/**
 * DSH session ↔ native session (Codex thread, Claude Code session). One live
 * native session per DSH session, with its own MCP bridge of DSH tools. The
 * binding is written to `stateDir/sessions.json` (./bindings.ts), so after a
 * restart the next step resumes the same native session (Codex `thread/resume`,
 * Claude Code `resume`). Switching the engine starts a new native session (the
 * adapter hands it the conversation so far); a changed model, effort,
 * permission level or system prompt resumes the same one with the new settings.
 */
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { reportNative } from "@tack/devkit";
import { Bindings, type Binding, type Engine } from "./bindings.js";
import { newcomer, type Known } from "./conversation.js";
import { startBridge, type Harness, type HarnessEvent, type Permissions, type Session, type SessionSpec, type ToolBridge, type ToolDefinition } from "@tack/harness";

export type { Engine } from "./bindings.js";

/** What a live engine process was started with; when a step wants anything else, it is replaced. */
interface Settings {
  engine: Engine;
  model?: string;
  effort?: string;
  instructions: string;
  permissions: Permissions;
}

interface Live {
  settings: Settings;
  binding: Binding;
  session: Session;
  bridge?: ToolBridge;
}

export interface Bound {
  session: Session;
  /** The native session was told nothing of the DSH conversation yet. */
  fresh: boolean;
  /** What it was told; undefined when an older Tack bound it. */
  known: Known | undefined;
  /** A one-off request with no DSH session (closed after the step). */
  ephemeral: boolean;
  key?: string;
}

export interface SessionsDeps {
  stateDir: string;
  harnesses: Record<Engine, Harness>;
  /** How far the engines' own tools may reach in this DSH session now; undefined: a one-off request. */
  permissions(dshSessionId: string | undefined): Promise<Permissions>;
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

const messageOf = (error: unknown): string => (error instanceof Error ? error.message : String(error));

const usable = (session: Session): boolean => session.status() !== "closed" && session.status() !== "failed";

const boundTo = (key: string, { session, binding }: Live): Bound => ({ session, fresh: binding.known?.users === 0, known: binding.known, ephemeral: false, key });

function specOf({ engine: _engine, ...settings }: Settings, cwd: string, toolsUrl: string | undefined, ephemeral: boolean): SessionSpec {
  return { ...settings, cwd, ephemeral, ...(toolsUrl !== undefined && { toolsUrl }) };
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
  private readonly bindings: Bindings;

  constructor(private readonly deps: SessionsDeps) {
    this.bindings = new Bindings(join(deps.stateDir, "sessions.json"));
  }

  /** The native session for this step (opened, resumed, or switched as needed). */
  async bind(request: BindRequest): Promise<Bound> {
    if (request.dshSessionId === undefined) {
      const session = await this.deps.harnesses[request.engine].start(specOf(await this.settings(request), tmpdir(), undefined, true));
      return { session, fresh: true, known: newcomer(request.instructions), ephemeral: true };
    }
    const key = request.dshSessionId;
    return this.inOrder(key, () => this.open(key, request));
  }

  /** The native session was sent everything up to `known`: later steps, also after a restart, send only what follows. */
  async delivered(bound: Bound, known: Known): Promise<void> {
    if (bound.key === undefined) return;
    const live = this.live.get(bound.key);
    if (live === undefined || live.session !== bound.session) return;
    const binding = { ...live.binding, known };
    this.live.set(bound.key, { ...live, binding });
    await this.save(bound.key, binding);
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

  private async settings({ engine, model, effort, instructions, dshSessionId }: BindRequest): Promise<Settings> {
    return { engine, instructions, permissions: await this.deps.permissions(dshSessionId), ...(model !== undefined && { model }), ...(effort !== undefined && { effort }) };
  }

  private async open(key: string, request: BindRequest): Promise<Bound> {
    const settings = await this.settings(request);
    const live = this.live.get(key);
    if (live !== undefined && usable(live.session) && isDeepStrictEqual(live.settings, settings)) return boundTo(key, live);
    const stored = live?.binding ?? this.bindings.get(key);
    if (live !== undefined) await this.drop(key, live);
    const { bridge, listeners } = await this.serveTools(key);
    let opened: { native: Session; known: Known | undefined };
    try {
      opened = await this.engine(settings, specOf(settings, this.deps.cwd(key), bridge?.url, false), stored);
    } catch (error) {
      await bridge?.close();
      throw error;
    }
    const { native, known } = opened;
    native.on(reportNative(key, request.engine));
    const binding: Binding = { engine: request.engine, nativeId: native.id, ...(request.model !== undefined && { model: request.model }), ...(known !== undefined && { known }) };
    const next: Live = { settings, binding, session: withBridgeEvents(native, listeners), ...(bridge !== undefined && { bridge }) };
    this.live.set(key, next);
    await this.save(key, binding);
    return boundTo(key, next);
  }

  /** DSH's tools for one native session, and who hears their calls. */
  private async serveTools(key: string): Promise<{ bridge?: ToolBridge; listeners: Set<(event: HarnessEvent) => void> }> {
    const listeners = new Set<(event: HarnessEvent) => void>();
    const { tools } = this.deps;
    if (tools === undefined) return { listeners };
    const bridge = await startBridge(() => tools(key));
    bridge.bind(key, (event) => {
      for (const listener of listeners) listener(event);
    });
    return { bridge, listeners };
  }

  /** The stored native session resumed, or a new one when there is none for this engine or it is gone. */
  private async engine(settings: Settings, spec: SessionSpec, stored: Binding | undefined): Promise<{ native: Session; known: Known | undefined }> {
    const harness = this.deps.harnesses[settings.engine];
    if (stored?.engine === settings.engine) {
      try {
        return { native: await harness.resume(stored.nativeId, spec), known: stored.known };
      } catch (error) {
        this.deps.warn?.(`tack-main: could not resume ${settings.engine} session ${stored.nativeId}; starting a new one: ${messageOf(error)}`);
      }
    }
    return { native: await harness.start(spec), known: newcomer(settings.instructions) };
  }

  /** Close a one-off session. */
  async release(bound: Bound): Promise<void> {
    if (bound.ephemeral) await bound.session.close({ force: true }).catch(() => {});
  }

  private async drop(key: string, live: Live): Promise<void> {
    this.live.delete(key);
    await live.session.close({ force: true }).catch((error: unknown) => this.deps.warn?.(`tack-main: closing the ${live.binding.engine} session of ${key}: ${messageOf(error)}`));
    await live.bridge?.close().catch(() => {});
  }

  /** A binding that cannot be written costs the resume after a restart, not the step. */
  private async save(key: string, binding: Binding): Promise<void> {
    await this.bindings.put(key, binding).catch((error: unknown) => this.deps.warn?.(messageOf(error)));
  }

  async close(): Promise<void> {
    await Promise.all([...new Set([...this.live.keys(), ...this.busy.keys()])].map((key) => this.end(key)));
  }
}
