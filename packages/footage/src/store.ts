/**
 * The record: one table in one SQLite file. A row is a session, a run, an
 * agent, a work item or a single call, and the rows refer to each other by
 * number, so a call costs some fifty bytes. Every process of this machine
 * writes to the same file. What a row never has: arguments, prompts, paths,
 * file contents, environment values.
 */
import { chmodSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import type { DatabaseSync, StatementSync } from "node:sqlite";
import type { Activity, ActivityKind, Outcome } from "@tack/devkit";

export type RowKind = ActivityKind | "session";

/** `cut`: its process ended before it did. */
export type RowOutcome = Outcome | "cut";

export interface Row {
  id: number;
  /** The id others know it by; calls have none. */
  key: string | null;
  parent: number | null;
  session: number | null;
  agent: number | null;
  run: number | null;
  item: number | null;
  step: string | null;
  kind: RowKind;
  name: string | null;
  plugin: string | null;
  /** Epoch milliseconds. */
  start: number;
  /** Absent while it goes on. */
  ms: number | null;
  outcome: RowOutcome | null;
  size: number | null;
}

export interface Limits {
  bytes: number;
  days: number;
}

const VERSION = 1;
const SCHEMA = `
  CREATE TABLE calls (
    id INTEGER PRIMARY KEY, key TEXT, parent INTEGER, session INTEGER, agent INTEGER, run INTEGER, item INTEGER, step TEXT,
    kind TEXT NOT NULL, name TEXT, plugin TEXT, start INTEGER NOT NULL, ms INTEGER, outcome TEXT, size INTEGER, pid INTEGER);
  CREATE UNIQUE INDEX calls_key ON calls(key) WHERE key IS NOT NULL;
  CREATE INDEX calls_start ON calls(start);
  CREATE INDEX calls_agent ON calls(agent, start) WHERE agent IS NOT NULL;
  CREATE INDEX calls_session ON calls(session, start) WHERE session IS NOT NULL;
  CREATE INDEX calls_run ON calls(run) WHERE run IS NOT NULL;
  CREATE INDEX calls_item ON calls(item) WHERE item IS NOT NULL;
  CREATE INDEX calls_whole ON calls(start) WHERE kind IN ('run', 'agent', 'item');
  CREATE INDEX calls_open ON calls(pid) WHERE outcome IS NULL;`;

const DAY = 24 * 3600_000;
/** Known things kept in memory; beyond it they are looked up again. */
const KNOWN = 50_000;
/** Calls between two looks at the size. */
const CHECK_EVERY = 20_000;

/** The kinds of {@link passing}, in SQL. */
const CALLS = "'tool', 'command', 'file'";

/** A call is told of twice, by one process: nobody else asks for it by its id. */
const passing = (kind: RowKind): boolean => kind === "tool" || kind === "command" || kind === "file";

const alive = (pid: number): boolean => {
  if (pid === process.pid) return false; // an earlier process had the same number
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

interface Known {
  id: number;
  kind: RowKind;
  session: number | null;
  start: number;
}

export class Footage {
  private readonly known = new Map<string, Known>();
  /** Calls going on in this process. */
  private readonly going = new Map<string, Known>();
  private readonly statements = new Map<string, StatementSync>();
  private written = 0;

  constructor(
    readonly db: DatabaseSync,
    private readonly limits: Limits = { bytes: 50 * 2 ** 20, days: 7 },
    private readonly now: () => number = Date.now,
  ) {
    // Before the first table: space freed later goes back to the disk.
    db.exec("PRAGMA auto_vacuum = INCREMENTAL; PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA journal_size_limit = 4194304;");
    this.whole(() => {
      const { user_version: version } = this.prepare("PRAGMA user_version").get() as { user_version: number };
      if (version === VERSION) return;
      db.exec(`DROP TABLE IF EXISTS calls; ${SCHEMA} PRAGMA user_version = ${VERSION};`);
    });
    this.closeCut();
    this.prune();
  }

  /** Open the file, making it if need be. Only its owner may read it. */
  static async open(path: string, limits?: Limits): Promise<Footage> {
    const { DatabaseSync } = await import("node:sqlite");
    mkdirSync(dirname(path), { recursive: true });
    const db = new DatabaseSync(path, { timeout: 2000 });
    chmodSync(path, 0o600);
    return new Footage(db, limits);
  }

  close(): void {
    this.db.close();
  }

  all(sql: string, ...values: (string | number | null)[]): Row[] {
    return this.prepare(sql).all(...values) as unknown as Row[];
  }

  get(id: number): Row | undefined {
    return this.prepare("SELECT * FROM calls WHERE id = ?").get(id) as unknown as Row | undefined;
  }

  /** The row of a session, run, agent, item or job. */
  find(key: string): Known | undefined {
    const known = this.going.get(key) ?? this.known.get(key);
    if (known !== undefined) return known;
    const row = this.prepare("SELECT id, kind, session, start FROM calls WHERE key = ?").get(key) as unknown as Known | undefined;
    if (row !== undefined) this.remember(key, row);
    return row;
  }

  /** Many at once cost a fraction of what each costs alone. One that cannot be written is left out; the last fault is returned. */
  recordAll(reports: readonly Activity[]): unknown {
    let fault: unknown;
    this.whole(() => {
      for (const said of reports) {
        try {
          this.record(said);
        } catch (error) {
          fault = error;
        }
      }
    });
    if (this.written >= CHECK_EVERY) {
      this.written = 0;
      this.prune();
    }
    return fault;
  }

  record(said: Activity): void {
    const at = said.at ?? this.now();
    const before = passing(said.kind) ? this.going.get(said.id) : this.find(said.id);
    if (before === undefined) this.insert(said, at);
    else this.change(before, said, at);
    if (said.outcome !== undefined && passing(said.kind)) this.going.delete(said.id);
    this.written += 1;
  }

  /** Remove what is too old, and the oldest while the file is too big. */
  prune(): void {
    let gone = 0;
    this.whole(() => {
      gone = this.dropBefore(this.now() - this.limits.days * DAY);
      while (this.bytes() > this.limits.bytes) {
        const cut = this.prepare(`SELECT start FROM calls WHERE kind IN (${CALLS}) ORDER BY start LIMIT 1 OFFSET (SELECT count(*) / 10 FROM calls WHERE kind IN (${CALLS}))`).get() as { start: number } | undefined;
        if (cut === undefined) break;
        gone += this.dropBefore(cut.start + 1);
      }
    });
    if (gone === 0) return;
    this.known.clear();
    this.db.exec("PRAGMA incremental_vacuum;");
  }

  /** Remove the calls that began before `start`, and each older session, run, agent, item or job that no row left refers to: a week-old session with a call of today stays. */
  private dropBefore(start: number): number {
    let gone = Number(this.prepare(`DELETE FROM calls WHERE start < ? AND kind IN (${CALLS})`).run(start).changes);
    const named = ["session", "agent", "run", "item"].map((column) => `AND NOT EXISTS (SELECT 1 FROM calls AS c WHERE c.${column} = calls.id AND c.id <> calls.id)`).join(" ");
    const whole = this.prepare(`DELETE FROM calls WHERE start < ? AND kind NOT IN (${CALLS}) ${named} AND id NOT IN (SELECT parent FROM calls WHERE parent IS NOT NULL AND parent IS NOT id)`);
    // The last agent of a run goes first, then the run, then its session.
    for (let last = -1; last !== 0; gone += last) last = Number(whole.run(start).changes);
    return gone;
  }

  /** What the rows take, without the pages that are free. */
  private bytes(): number {
    const read = (name: string): number => Object.values(this.prepare(`PRAGMA ${name}`).get() as Record<string, number>)[0]!;
    return (read("page_count") - read("freelist_count")) * read("page_size");
  }

  private insert(said: Activity, at: number): Known {
    // Known by a finished call alone: it began its length ago.
    const start = said.at === undefined && said.ms !== undefined ? at - said.ms : at;
    const refs = this.refs(said, at);
    const { lastInsertRowid } = this.prepare(
      "INSERT INTO calls (key, parent, session, agent, run, item, step, kind, name, plugin, start, ms, outcome, size, pid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    ).run(
      passing(said.kind) ? null : said.id, refs.parent, refs.session, refs.agent, refs.run, refs.item, said.step ?? null, said.kind, said.name ?? null, said.plugin ?? null,
      Math.round(start), said.outcome === undefined ? null : Math.round(said.ms ?? 0), said.outcome ?? null, said.size ?? null, process.pid,
    );
    const known: Known = { id: Number(lastInsertRowid), kind: said.kind, session: refs.session, start };
    if (!passing(said.kind)) this.remember(said.id, known);
    else if (said.outcome === undefined) this.going.set(said.id, known);
    return known;
  }

  private change(row: Known, said: Activity, at: number): void {
    const ms = said.outcome === undefined ? null : Math.max(0, Math.round(said.ms ?? at - row.start));
    if (passing(said.kind)) {
      this.prepare("UPDATE calls SET ms = ?, outcome = ? WHERE id = ?").run(ms, said.outcome ?? null, row.id);
      return;
    }
    const refs = this.refs(said, at);
    const pick = (column: string): string => (said.rough === true ? `${column} = coalesce(${column}, ?)` : `${column} = coalesce(?, ${column})`);
    // Said to go on, it goes on: a child that got a further message, an item taken up again.
    const over = said.rough === true && said.outcome !== undefined ? "ms = coalesce(ms, ?), outcome = coalesce(outcome, ?)" : "ms = ?, outcome = ?";
    this.prepare(`UPDATE calls SET ${["parent", "session", "agent", "run", "item", "step", "name", "plugin", "size"].map(pick).join(", ")}, ${over}, pid = ? WHERE id = ?`).run(
      refs.parent, refs.session, refs.agent, refs.run, refs.item, said.step ?? null, said.name ?? null, said.plugin ?? null, said.size ?? null,
      ms, said.outcome ?? null, process.pid, row.id,
    );
    if (refs.session !== null) row.session = said.rough === true ? (row.session ?? refs.session) : refs.session;
    if (row.kind === "session") this.becomeAgent(row, said.kind);
  }

  /** Its first call was told of before the agent itself, and it was taken for a session of its own. */
  private becomeAgent(row: Known, kind: RowKind): void {
    row.kind = kind;
    this.prepare("UPDATE calls SET kind = ? WHERE id = ?").run(kind, row.id);
    this.prepare("UPDATE calls SET session = ? WHERE session = ?").run(row.session, row.id);
    this.known.clear();
  }

  /** The rows a report names; one that nobody told of yet is made. */
  private refs(said: Activity, at: number): Record<"parent" | "session" | "agent" | "run" | "item", number | null> {
    const ref = (key: string | undefined, kind: RowKind): Known | undefined => {
      if (key === undefined) return undefined;
      const found = this.find(key);
      if (found !== undefined) return found;
      return this.insert({ id: key, kind: kind as ActivityKind }, at);
    };
    const session = ref(said.session, "session");
    const agent = ref(said.agent, "session");
    const run = ref(said.run, "run");
    const item = ref(said.item, "item");
    const parent = ref(said.parent, "session") ?? agent;
    const near = [agent, parent, run].find((row) => row !== undefined);
    return {
      parent: parent?.id ?? null,
      session: session?.id ?? (near?.kind === "session" ? near.id : (near?.session ?? null)),
      agent: agent?.id ?? null,
      run: run?.id ?? null,
      item: item?.id ?? null,
    };
  }

  private remember(key: string, row: Known): void {
    if (this.known.size >= KNOWN) this.known.clear();
    this.known.set(key, row);
  }

  /** What was going on in a process that is gone ended with it. A job runs on without Tack, and an item is no process. */
  private closeCut(): void {
    const pids = this.prepare("SELECT DISTINCT pid FROM calls WHERE outcome IS NULL").all() as { pid: number }[];
    for (const { pid } of pids) {
      if (alive(pid)) continue;
      const { last } = this.prepare("SELECT max(start + coalesce(ms, 0)) AS last FROM calls WHERE pid = ?").get(pid) as { last: number };
      this.prepare("UPDATE calls SET outcome = 'cut', ms = max(0, ? - start) WHERE pid = ? AND outcome IS NULL AND kind NOT IN ('session', 'item', 'job')").run(last, pid);
    }
  }

  private whole(work: () => void): void {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      work();
      this.db.exec("COMMIT");
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  private prepare(sql: string): StatementSync {
    let statement = this.statements.get(sql);
    if (statement === undefined) this.statements.set(sql, (statement = this.db.prepare(sql)));
    return statement;
  }
}
