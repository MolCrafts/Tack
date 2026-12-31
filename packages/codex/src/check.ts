/**
 * `tack check` for Codex: what this machine's Codex login can run, checked
 * the way the `codex` subagent provider runs it — the package-local Codex
 * release over its app-server protocol, one ephemeral read-only thread, one
 * turn asking for a fixed reply. Nothing is written and no session is kept.
 */
import { spawn } from "node:child_process";
import { tmpdir } from "node:os";
import { scrubbedParentEnv } from "@deepseek-ai/dsh-subprocess";
import { appServerArgv, CODEX_VERSION } from "./binary.js";
import { codexCredentialEnv } from "./credentials.js";
import { CodexAppServer, describeTurnError, errorMessage } from "./wire.js";

export const CHECK_PROMPT = "Reply with exactly: OK";

export interface CodexCheckOptions {
  /** The model to try; omitted, the login's default. */
  model?: string;
  effort?: "none" | "minimal" | "low" | "medium" | "high" | "xhigh";
  /** Layered over the scrubbed environment a real run gets (the row's `env`). */
  env?: Record<string, string>;
  cwd?: string;
  timeoutMs?: number;
  /** Only list the offered models; run no turn. */
  listOnly?: boolean;
}

export interface CodexCheck {
  version: string;
  /** Models the login is offered; empty when the list could not be read. */
  offered: { id: string; isDefault: boolean }[];
  /** The model Codex says it runs. */
  model?: string;
  ok: boolean;
  answer?: string;
  error?: string;
  ms: number;
}

export async function checkCodex(options: CodexCheckOptions = {}): Promise<CodexCheck> {
  const started = Date.now();
  const [bin, ...args] = appServerArgv();
  const child = spawn(bin!, args, { cwd: options.cwd ?? tmpdir(), env: { ...scrubbedParentEnv(), ...codexCredentialEnv(options.env), ...options.env }, stdio: ["pipe", "pipe", "pipe"] });
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => void (stderr = (stderr + chunk.toString()).slice(-2048)));
  const abort = new AbortController();
  const timer = setTimeout(() => abort.abort(new Error(`no answer within ${Math.round((options.timeoutMs ?? 120_000) / 1000)} s`)), options.timeoutMs ?? 120_000);
  const server = new CodexAppServer(child.stdout, child.stdin);
  const exited = new Promise<never>((_, reject) => {
    child.once("error", reject);
    child.once("exit", (code, signal) => reject(new Error(`codex app-server exited (code ${code ?? "none"}, signal ${signal ?? "none"})${stderr.trim() ? `: ${stderr.trim()}` : ""}`)));
  });
  exited.catch(() => {});
  const result: CodexCheck = { version: CODEX_VERSION, offered: [], ok: false, ms: 0 };
  try {
    await Promise.race([server.initialize("check", abort.signal), exited]);
    result.offered = await Promise.race([server.listModels(abort.signal), exited]).catch(() => []);
    if (options.listOnly === true) {
      result.ok = result.offered.length > 0;
      if (!result.ok) result.error = "Codex listed no models for this login";
      return result;
    }
    await Promise.race([server.startThread({ cwd: options.cwd ?? tmpdir(), ephemeral: true, permissionMode: "never", ...(options.model !== undefined && { model: options.model }) }, abort.signal), exited]);
    if (server.model !== undefined) result.model = server.model;
    const outcome = await Promise.race([server.runTurn([CHECK_PROMPT], options.effort !== undefined ? { effort: options.effort } : {}, abort.signal), exited]);
    if (outcome.answer !== undefined) result.answer = outcome.answer.trim();
    if (outcome.status === "completed" && outcome.answer !== undefined) result.ok = true;
    else result.error = outcome.error !== undefined ? describeTurnError(outcome.error, result.model) : `turn ${outcome.status}`;
  } catch (error) {
    result.error = abort.signal.aborted ? errorMessage(abort.signal.reason) : errorMessage(error);
  } finally {
    clearTimeout(timer);
    server.close();
    child.stdin.end();
    child.kill("SIGTERM");
    result.ms = Date.now() - started;
  }
  return result;
}
