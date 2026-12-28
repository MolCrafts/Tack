/**
 * Durable state. The engine is the only writer.
 *
 * The table shape mirrors DSH's storage-domain `KvTable` (synchronous reads
 * from memory, awaited writes), so the DSH adapter hands the engine a domain
 * opened through `ctx.storage.domain` unchanged. Outside DSH, and when a host
 * lacks the storage domain, `FileStore` keeps the same shape in one JSON file
 * under the state directory, written atomically.
 */
import { readFileSync } from "node:fs";
import { writeAtomic } from "@tack/lab";
import type { Effect, Task, Trigger } from "./model.js";

export interface KvTable<V> {
  get(key: string): V | undefined;
  entries(): IterableIterator<[string, V]>;
  readonly size: number;
  put(key: string, value: V): Promise<void>;
  delete(key: string): Promise<boolean>;
}

/** An event whose sender's permission could not be checked: asked again until GitHub answers. */
export interface Deferred {
  trigger: Trigger;
  since: number;
  tries: number;
  nextAt: number;
}

export interface GlobalState {
  paused: boolean;
  /** Per-repo polling cursors (ISO timestamps). */
  cursors: Record<string, string>;
  effectSeq: number;
  deferred?: Deferred[];
}

export interface Store {
  tasks: KvTable<Task>;
  /** Seen trigger ids → first-seen epoch ms (dedupe). */
  triggers: KvTable<number>;
  effects: KvTable<Effect>;
  global: { get(): GlobalState; set(value: GlobalState): Promise<void> };
  close(): Promise<void>;
}

export const INITIAL_GLOBAL: GlobalState = { paused: false, cursors: {}, effectSeq: 0 };

class MapTable<V> implements KvTable<V> {
  constructor(
    readonly map: Map<string, V>,
    private readonly persist: () => Promise<void>,
  ) {}
  get(key: string): V | undefined {
    return this.map.get(key);
  }
  entries(): IterableIterator<[string, V]> {
    return this.map.entries();
  }
  get size(): number {
    return this.map.size;
  }
  async put(key: string, value: V): Promise<void> {
    this.map.set(key, structuredClone(value));
    await this.persist();
  }
  async delete(key: string): Promise<boolean> {
    const had = this.map.delete(key);
    if (had) await this.persist();
    return had;
  }
}

interface FileShape {
  version: 1;
  global: GlobalState;
  tasks: Record<string, Task>;
  triggers: Record<string, number>;
  effects: Record<string, Effect>;
}

/** One JSON file; every write rewrites it through a temp file and rename. Path undefined → memory only. */
export class FileStore implements Store {
  readonly tasks: MapTable<Task>;
  readonly triggers: MapTable<number>;
  readonly effects: MapTable<Effect>;
  private globalValue: GlobalState;
  private chain: Promise<void> = Promise.resolve();

  constructor(private readonly path?: string) {
    let data: FileShape | undefined;
    if (path !== undefined) {
      try {
        data = JSON.parse(readFileSync(path, "utf8")) as FileShape;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw new Error(`superagent: cannot read state file ${path}: ${String(error)}`, { cause: error });
      }
    }
    const persist = (): Promise<void> => this.flush();
    this.tasks = new MapTable(new Map(Object.entries(data?.tasks ?? {})), persist);
    this.triggers = new MapTable(new Map(Object.entries(data?.triggers ?? {})), persist);
    this.effects = new MapTable(new Map(Object.entries(data?.effects ?? {})), persist);
    this.globalValue = { ...INITIAL_GLOBAL, ...data?.global };
  }

  readonly global = {
    get: (): GlobalState => structuredClone(this.globalValue),
    set: async (value: GlobalState): Promise<void> => {
      this.globalValue = structuredClone(value);
      await this.flush();
    },
  };

  private flush(): Promise<void> {
    const path = this.path;
    if (path === undefined) return Promise.resolve();
    this.chain = this.chain.then(() => {
      const shape: FileShape = {
        version: 1,
        global: this.globalValue,
        tasks: Object.fromEntries(this.tasks.map),
        triggers: Object.fromEntries(this.triggers.map),
        effects: Object.fromEntries(this.effects.map),
      };
      writeAtomic(path, JSON.stringify(shape));
    });
    return this.chain;
  }

  close(): Promise<void> {
    return this.chain;
  }
}
