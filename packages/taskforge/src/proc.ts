/** Run an executable (argv, never a shell) and collect its output. */
import { spawn } from "node:child_process";

export interface ProcResult {
  code: number | null;
  stdout: string;
  stderr: string;
  /** Set when the executable could not be started (e.g. ENOENT). */
  spawnError?: string;
  timedOut: boolean;
}

export interface ProcOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
}

const LIMIT = 16 * 1024 * 1024;

export function runProc(argv: readonly string[], options: ProcOptions = {}): Promise<ProcResult> {
  return new Promise((resolve) => {
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    let settled = false;
    const done = (result: Omit<ProcResult, "stdout" | "stderr" | "timedOut">) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ ...result, stdout, stderr, timedOut });
    };
    const child = spawn(argv[0]!, argv.slice(1), {
      cwd: options.cwd,
      env: options.env ?? process.env,
      stdio: ["pipe", "pipe", "pipe"],
      ...(options.signal !== undefined && { signal: options.signal }),
    });
    const timer = setTimeout(() => {
      timedOut = true;
      child.kill("SIGKILL");
    }, options.timeoutMs ?? 600_000);
    child.stdout.on("data", (chunk: Buffer) => {
      if (stdout.length < LIMIT) stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk: Buffer) => {
      if (stderr.length < LIMIT) stderr += chunk.toString();
    });
    child.on("error", (error: NodeJS.ErrnoException) => done({ code: null, spawnError: error.code ?? error.message }));
    child.on("close", (code) => done({ code }));
    child.stdin.on("error", () => undefined);
    if (options.input !== undefined) child.stdin.write(options.input);
    child.stdin.end();
  });
}

/** Parse a CLI's JSON output: a bare document or a JSON-RPC envelope (`result` / `error`). */
export function parseCliJson(stdout: string): { result?: unknown; error?: { code?: unknown; message?: string; data?: unknown } } {
  const text = stdout.trim();
  const last = text.lastIndexOf("\n{");
  const candidates = [text, last >= 0 ? text.slice(last + 1) : undefined].filter((item): item is string => item !== undefined && item !== "");
  for (const candidate of candidates) {
    try {
      const parsed = JSON.parse(candidate) as Record<string, unknown>;
      if (parsed !== null && typeof parsed === "object" && parsed.jsonrpc === "2.0") {
        if (parsed.error !== undefined) return { error: parsed.error as { message?: string } };
        return { result: parsed.result };
      }
      return { result: parsed };
    } catch {
      // Try the next candidate.
    }
  }
  return { error: { message: `not JSON: ${text.slice(0, 500)}` } };
}
