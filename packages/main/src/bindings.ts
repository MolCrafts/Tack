/**
 * Which native session belongs to which DSH session, in one file shared by
 * every Tack process of this home (`tack web`, `tack run`). Each write re-reads
 * the file under a lock and changes one entry, so processes keep each other's.
 * A binding not used for {@link KEEP_DAYS} days is over: its session then
 * starts a new native one with the conversation so far.
 */
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type { Known } from "./conversation.js";

export type Engine = "codex" | "claude-code";

export interface Binding {
  engine: Engine;
  nativeId: string;
  model?: string;
  /** What the native session was told. */
  known: Known;
}

/** `usedAt`: when a step last used it. */
type Table = Readonly<Record<string, Binding & { usedAt: string }>>;

export const KEEP_DAYS = 60;
const KEEP_MS = KEEP_DAYS * 24 * 3600_000;
/** A lock is held for one read and one write; an older one was left by a process that died. */
const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 15_000;

/** Bindings still in use. */
const current = (table: Table): Table => Object.fromEntries(Object.entries(table).filter(([, { usedAt }]) => Date.now() - Date.parse(usedAt) <= KEEP_MS));

export class Bindings {
  private readonly lock: string;

  constructor(private readonly file: string) {
    this.lock = `${file}.lock`;
    mkdirSync(dirname(file), { recursive: true });
  }

  get(key: string): Binding | undefined {
    return this.read()[key];
  }

  /** Record a session's binding as used now. */
  async put(key: string, binding: Binding): Promise<void> {
    await this.locked(() => {
      const table: Table = { ...this.read(), [key]: { ...binding, usedAt: new Date().toISOString() } };
      const temp = `${this.file}.${process.pid}.tmp`;
      writeFileSync(temp, `${JSON.stringify(table, null, 2)}\n`);
      renameSync(temp, this.file);
    });
  }

  private read(): Table {
    if (!existsSync(this.file)) return {};
    try {
      return current(JSON.parse(readFileSync(this.file, "utf8")) as Table);
    } catch (error) {
      throw new Error(`tack-main: cannot read ${this.file} (delete it to start new native sessions): ${error instanceof Error ? error.message : String(error)}`, { cause: error });
    }
  }

  private async locked(change: () => void): Promise<void> {
    const deadline = Date.now() + LOCK_WAIT_MS;
    while (!this.take()) {
      if (Date.now() > deadline) throw new Error(`tack-main: ${this.lock} is held by another process`);
      await sleep(20);
    }
    try {
      change();
    } finally {
      rmSync(this.lock, { force: true });
    }
  }

  private take(): boolean {
    try {
      closeSync(openSync(this.lock, "wx"));
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = statSync(this.lock, { throwIfNoEntry: false });
    if (held !== undefined && Date.now() - held.mtimeMs > LOCK_STALE_MS) rmSync(this.lock, { force: true });
    return false;
  }
}
