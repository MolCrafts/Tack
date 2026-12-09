/**
 * TaskFoundry's blind completion alarm (contracts/blind-alarm.md) on a Tack host.
 *
 * TaskFoundry arms an alarm per attempt with a trusted origin thread
 * (`CODEX_THREAD_ID`) and a queue binary called as
 * `<bin> queue --thread <id> --message <text>`; its own host-side watcher
 * (`alarm_cli run`) decides when to notify (finished, supervisor gone, deadline).
 * Here the queue binary writes the message into a spool, and the plugin wakes
 * the session that started the attempt. TaskFoundry's code is used unchanged.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TaskforgeConfig } from "./config.js";
import { parseCliJson, runProc } from "./proc.js";

export interface Notification {
  file: string;
  thread: string;
  sessionId?: string;
  message: string;
  queued_at: number;
}

export type Waker = (sessionId: string, text: string) => Promise<void>;

export class BlindAlarms {
  constructor(private readonly config: TaskforgeConfig) {}

  private get spool(): string {
    return join(this.config.stateDir, "alarm-spool");
  }

  private get threadsFile(): string {
    return join(this.config.stateDir, "alarm-threads.json");
  }

  /** The queue binary TaskFoundry calls; writes one message file atomically. */
  queueBinary(): string {
    const bin = join(this.config.stateDir, "bin", "tf-queue");
    mkdirSync(join(this.config.stateDir, "bin"), { recursive: true });
    mkdirSync(this.spool, { recursive: true });
    writeFileSync(
      bin,
      `#!/usr/bin/env python3
# TaskFoundry alarm queue adapter for Tack: <bin> queue --thread ID --message TEXT
import json, os, sys, time, uuid
SPOOL = ${JSON.stringify(this.spool)}
args = sys.argv[1:]
if not args or args[0] != "queue" or "--thread" not in args or "--message" not in args:
    sys.exit("usage: tf-queue queue --thread ID --message TEXT")
thread = args[args.index("--thread") + 1]
message = args[args.index("--message") + 1]
uuid.UUID(thread)
os.makedirs(SPOOL, exist_ok=True)
name = f"{time.time():.6f}-{uuid.uuid4().hex}"
tmp = os.path.join(SPOOL, "." + name + ".tmp")
with open(tmp, "w", encoding="utf-8") as handle:
    json.dump({"thread": thread, "message": message, "queued_at": time.time()}, handle, ensure_ascii=False)
os.rename(tmp, os.path.join(SPOOL, name + ".json"))
`,
    );
    chmodSync(bin, 0o755);
    return bin;
  }

  private threads(): Record<string, string> {
    try {
      return JSON.parse(readFileSync(this.threadsFile, "utf8")) as Record<string, string>;
    } catch {
      return {};
    }
  }

  private bindThread(sessionId: string): string {
    const thread = randomUUID();
    const map = this.threads();
    map[thread] = sessionId;
    mkdirSync(this.config.stateDir, { recursive: true });
    writeFileSync(this.threadsFile, JSON.stringify(map, null, 2));
    return thread;
  }

  /**
   * Wait for the attempt's started.json, arm TaskFoundry's alarm bound to the
   * calling session, and start its detached watcher. Returns what happened.
   */
  async armWhenStarted(task: string, round: number, executionId: string, sessionId: string | undefined, running: () => boolean, signal: AbortSignal): Promise<Record<string, unknown>> {
    if (sessionId === undefined) return { armed: false, reason: "no calling session to notify" };
    const runtime = await this.waitForStart(task, round, executionId, running, signal);
    if (runtime === undefined) return { armed: false, reason: "the attempt never started (no started.json); the service result says why" };
    const thread = this.bindThread(sessionId);
    const root = this.config.taskfoundry.root;
    const python = this.config.taskfoundry.python;
    const arm = await runProc([python, "-B", "-m", "stage04_blind.alarm_cli", "arm", "--task-dir", task, "--round", String(round), "--execution-id", executionId, "--runtime-dir", runtime, "--queue-binary", this.queueBinary()], {
      cwd: root,
      env: { ...process.env, CODEX_THREAD_ID: thread },
      signal,
      timeoutMs: 60_000,
    });
    const armed = parseCliJson(arm.stdout).result as { armed?: boolean; alarm_dir?: string; error?: string } | undefined;
    if (arm.code !== 0 || armed?.alarm_dir === undefined) return { armed: false, reason: armed?.error ?? (arm.stderr.trim() || "alarm arm failed") };
    const log = openSync(join(armed.alarm_dir, "watcher.log"), "a");
    const watcher = spawn(python, ["-B", "-m", "stage04_blind.alarm_cli", "run", "--alarm-dir", armed.alarm_dir], { cwd: root, detached: true, stdio: ["ignore", log, log] });
    watcher.unref();
    return { armed: true, alarm_dir: armed.alarm_dir, watcher_pid: watcher.pid, thread };
  }

  private async waitForStart(task: string, round: number, executionId: string, running: () => boolean, signal: AbortSignal): Promise<string | undefined> {
    const tail = join("trace", "validation", "blind", `round-${String(round).padStart(2, "0")}`, "lavas", executionId, "runtime");
    for (;;) {
      for (const question of safeList(join(task, "artifacts"))) {
        for (const revision of safeList(join(task, "artifacts", question))) {
          const runtime = join(task, "artifacts", question, revision, tail);
          if (existsSync(join(runtime, "started.json"))) return runtime;
        }
      }
      if (!running() || signal.aborted) return undefined;
      await new Promise((resolve) => setTimeout(resolve, 5_000));
    }
  }

  /** Undelivered notifications, oldest first. */
  pending(): Notification[] {
    const threads = this.threads();
    return safeList(this.spool)
      .filter((name) => name.endsWith(".json"))
      .sort()
      .flatMap((name) => {
        try {
          const value = JSON.parse(readFileSync(join(this.spool, name), "utf8")) as { thread: string; message: string; queued_at: number };
          const sessionId = threads[value.thread];
          return [{ file: name, thread: value.thread, message: value.message, queued_at: value.queued_at, ...(sessionId !== undefined && { sessionId }) }];
        } catch {
          return [];
        }
      });
  }

  /** Mark a notification handled (moved to delivered/; nothing is deleted). */
  done(item: Notification): void {
    const target = join(this.spool, "delivered");
    mkdirSync(target, { recursive: true });
    renameSync(join(this.spool, item.file), join(target, item.file));
  }

  /** Wake each notification's origin session; failures stay queued for the next pass. */
  async deliver(wake: Waker): Promise<number> {
    let delivered = 0;
    for (const item of this.pending()) {
      if (item.sessionId === undefined) continue;
      try {
        await wake(item.sessionId, item.message);
        this.done(item);
        delivered++;
      } catch {
        // Retried on the next pass; tf_blind_status also shows it.
      }
    }
    return delivered;
  }
}

function safeList(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

/** Execution ids in taskfoundry-lavas' own format (`<UTC stamp>-<8 hex>`). */
export function newExecutionId(now: Date = new Date()): string {
  return `${now.toISOString().replace(/[-:]/gu, "").replace(/\.\d+Z$/u, "Z")}-${randomUUID().slice(0, 8)}`;
}
