/**
 * Terminal side: reach the `tack web` that runs Tack's development plugins.
 *
 * The login is the one `tack agent login` saved ($TACK_HOME/agent-auth.json:
 * the owner cookie per origin, and the default origin); this module is the only
 * one that reads or writes that file. When no logged-in `tack web` answers,
 * `connectWeb` starts one in the background (`tack web --no-open`, output in
 * $TACK_HOME/web/web.log) and logs in with the launch link it prints, unless
 * told not to. Before starting one it logs in to a running `tack web` of this
 * home through its instance file ($TACK_HOME/web/instances/<pid>.json,
 * written by `tack-web-instance`), so no launch link has to be pasted; that
 * login is for this call only and leaves the saved default as it is.
 */
import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { chmodSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";

/** What Tack passes a plugin command (see Tack's plugin-commands.ts). */
export interface CommandContext {
  home: string;
  out(text: string): void;
  err(text: string): void;
}

/** A failure the command reports as one line, with exit code 1; `code` names the ones a caller tells apart. */
export class CommandError extends Error {
  constructor(message: string, readonly code?: "url-invalid" | "token-missing" | "login-refused") {
    super(message);
  }
}

export interface WebConnection {
  origin: string;
  cookie: string;
}

/** What the client reaches outside itself; tests replace each. */
export interface WebClientDeps {
  fetch: typeof globalThis.fetch;
  env: NodeJS.ProcessEnv;
  cwd: string;
  /** Start `tack web` in the background in `cwd`; returns the launch link it printed. */
  startWeb(home: string, cwd: string): Promise<string>;
  sleep(ms: number): Promise<void>;
}

/** The saved logins: the owner cookie per origin, and the origin used when none is named. */
export interface AuthState {
  default?: string;
  origins: Record<string, { cookie: string }>;
}

const authPath = (home: string) => join(home, "agent-auth.json");
export const webLogPath = (home: string) => join(home, "web", "web.log");

const isAuthState = (value: unknown): value is Partial<AuthState> => {
  const { default: fallback, origins = {} } = (value ?? {}) as { default?: unknown; origins?: unknown };
  return typeof value === "object" && value !== null && !Array.isArray(value) && (fallback === undefined || typeof fallback === "string")
    && typeof origins === "object" && origins !== null && Object.values(origins).every((row) => typeof (row as { cookie?: unknown } | null)?.cookie === "string");
};

/** The saved logins; none when there is no file. A file that is not one is set aside as `.bad`, never written over. */
export function readAuth(home: string, warn: (text: string) => void = (text) => void process.stderr.write(text)): AuthState {
  const path = authPath(home);
  let text: string;
  try {
    text = readFileSync(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { origins: {} };
    throw new CommandError(`cannot read the saved logins: ${(error as Error).message}`);
  }
  try {
    const value = JSON.parse(text) as unknown;
    if (isAuthState(value)) return { origins: {}, ...value };
  } catch {
    // Not JSON: set aside below.
  }
  renameSync(path, `${path}.bad`);
  warn(`tack: warning: the saved logins were unreadable and are now in ${path}.bad; log in again with \`tack agent login <launch link>\`\n`);
  return { origins: {} };
}

function writeAuth(home: string, state: AuthState): void {
  const path = authPath(home);
  const temporary = `${path}.${process.pid}.${randomUUID()}.tmp`;
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  try {
    writeFileSync(temporary, JSON.stringify(state, null, 2) + "\n", { mode: 0o600, flag: "wx" });
    chmodSync(temporary, 0o600);
    renameSync(temporary, path);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
}

/** A running `tack web` of this home, from its instance file. */
export interface WebInstance {
  pid: number;
  origin: string;
  launchUrl: string;
  cwd: string;
  startedAt: string;
}

const alive = (pid: number): boolean => {
  if (pid === process.pid) return true;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
};

/** The running `tack web` processes of this home, newest first; files of dead processes are removed. */
export function webInstances(home: string): WebInstance[] {
  const dir = join(home, "web", "instances");
  let names: string[];
  try {
    names = readdirSync(dir).filter((name) => /^\d+\.json$/u.test(name));
  } catch {
    return [];
  }
  const found: WebInstance[] = [];
  for (const name of names) {
    const path = join(dir, name);
    let row: Partial<WebInstance>;
    try {
      row = JSON.parse(readFileSync(path, "utf8")) as Partial<WebInstance>;
    } catch {
      continue;
    }
    if (typeof row.pid !== "number" || typeof row.origin !== "string" || typeof row.launchUrl !== "string") continue;
    if (!alive(row.pid)) {
      rmSync(path, { force: true });
      continue;
    }
    found.push({ pid: row.pid, origin: row.origin, launchUrl: row.launchUrl, cwd: String(row.cwd ?? ""), startedAt: String(row.startedAt ?? "") });
  }
  return found.sort((a, b) => b.startedAt.localeCompare(a.startedAt));
}

/** Log in to the newest running `tack web` of this home (at `origin`, when given) through its instance file. Nothing is saved: the file is there as long as that process. */
export async function discoverWeb(home: string, fetch: typeof globalThis.fetch, origin?: string): Promise<WebConnection | undefined> {
  for (const instance of webInstances(home)) {
    if (origin !== undefined && instance.origin !== origin) continue;
    try {
      return await exchange(fetch, instance.launchUrl);
    } catch {
      // A process that stopped between the listing and the login; try the next.
    }
  }
  return undefined;
}

/** The origin of an http(s) URL. */
export function originOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new CommandError(`not a URL: ${value}`, "url-invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new CommandError(`not an http(s) URL: ${value}`, "url-invalid");
  return url.origin;
}

/** Exchange a launch link for the owner cookie. */
async function exchange(fetch: typeof globalThis.fetch, launchUrl: string): Promise<WebConnection> {
  const origin = originOf(launchUrl);
  if (!new URL(launchUrl).searchParams.get("token")) throw new CommandError("pass the launch link `tack web` printed, including its token", "token-missing");
  const response = await fetch(launchUrl, { redirect: "manual" });
  const cookie = response.headers.getSetCookie().map((value) => value.split(";")[0]!).find(Boolean);
  if (response.status < 300 || response.status >= 400 || cookie === undefined) {
    throw new CommandError(`the launch link of ${origin} was refused; it is valid only for the running \`tack web\` process`, "login-refused");
  }
  return { origin, cookie };
}

/** Log in with a launch link and save it as the default login. */
export async function login(home: string, fetch: typeof globalThis.fetch, launchUrl: string): Promise<WebConnection> {
  const connection = await exchange(fetch, launchUrl);
  const state = readAuth(home);
  writeAuth(home, { ...state, default: connection.origin, origins: { ...state.origins, [connection.origin]: { cookie: connection.cookie } } });
  return connection;
}

/** How `tack web` at this origin answers `path` with this login: served, not served (the plugin is not in its profile), or not at all. */
async function probe(deps: WebClientDeps, connection: WebConnection, path: string): Promise<"served" | "missing" | "down"> {
  try {
    const response = await deps.fetch(`${connection.origin}${path}`, { headers: { cookie: connection.cookie, accept: "application/json" }, redirect: "manual" });
    if (response.ok) return "served";
    return response.status === 404 ? "missing" : "down";
  } catch {
    return "down";
  }
}

/**
 * A logged-in `tack web` that serves `probe` (a plugin's API path): the
 * `url` given, else TACK_WEB_URL, else the last login; started when none
 * answers and `start` allows it.
 */
export async function connectWeb(
  ctx: CommandContext,
  deps: WebClientDeps,
  options: { probe: string; plugin: string; url?: string; start: boolean; cwd: string },
): Promise<WebConnection> {
  const state = readAuth(ctx.home, ctx.err);
  const explicit = options.url ?? deps.env.TACK_WEB_URL;
  const origin = explicit !== undefined ? originOf(explicit) : state.default;
  const cookie = origin === undefined ? undefined : state.origins[origin]?.cookie;
  const notServed = (at: string) => new CommandError(`the \`tack web\` at ${at} does not serve ${options.plugin} (${options.probe}): it is not in that profile, or not configured there`);
  if (origin !== undefined && cookie !== undefined) {
    const found = await probe(deps, { origin, cookie }, options.probe);
    if (found === "served") return { origin, cookie };
    // A running `tack web` without the plugin is an answer: starting a second one would only collide with it.
    if (found === "missing") throw notServed(origin);
  }
  const discovered = await discoverWeb(ctx.home, deps.fetch, explicit === undefined ? undefined : origin);
  if (discovered !== undefined) {
    const found = await probe(deps, discovered, options.probe);
    if (found === "served") return discovered;
    if (found === "missing") throw notServed(discovered.origin);
  }
  if (explicit !== undefined) throw new CommandError(`no logged-in \`tack web\` answers at ${origin}; run \`tack agent login <launch link>\` with the link it printed`);
  if (!options.start) throw new CommandError(`no \`tack web\` answers; start one (\`tack web\`) and log in with \`tack agent login <launch link>\`, or drop --no-start`);
  ctx.err("no `tack web` answers; starting one in the background\n");
  const connection = await login(ctx.home, deps.fetch, await deps.startWeb(ctx.home, options.cwd));
  if ((await probe(deps, connection, options.probe)) !== "served") throw notServed(connection.origin);
  ctx.err(`\`tack web\` is serving ${connection.origin} (log: ${webLogPath(ctx.home)})\n`);
  return connection;
}

/** One JSON call to a plugin's owner route: GET with `query`, or POST `body`. Errors carry the route's own message. */
export async function webApi(deps: WebClientDeps, connection: WebConnection, path: string, init: { query?: Record<string, string>; body?: unknown } = {}): Promise<Record<string, unknown>> {
  const url = new URL(`${connection.origin}${path}`);
  for (const [key, value] of Object.entries(init.query ?? {})) url.searchParams.set(key, value);
  const send = () => deps.fetch(url, {
    method: init.body === undefined ? "GET" : "POST",
    redirect: "manual",
    headers: { cookie: connection.cookie, accept: "application/json", ...(init.body !== undefined && { "content-type": "application/json" }) },
    ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
  });
  // The server may close an idle connection just as it is used again. A read is asked once more; a POST may have been taken.
  const response = await send().catch((error: unknown) => {
    if (init.body !== undefined) throw error;
    return send();
  });
  let value: Record<string, unknown>;
  try {
    value = (await response.json()) as Record<string, unknown>;
  } catch {
    throw new CommandError(`tack web answered HTTP ${response.status} without JSON`);
  }
  if (!response.ok) throw new CommandError(typeof value.error === "string" ? value.error : `tack web answered HTTP ${response.status}`);
  return value;
}

/** The default `startWeb`: `tack web --no-open` detached, its output in $TACK_HOME/web/web.log. */
export async function startWeb(home: string, cwd: string): Promise<string> {
  const log = webLogPath(home);
  mkdirSync(dirname(log), { recursive: true });
  const fd = openSync(log, "w"); // only reached when no `tack web` answers, so no live one writes here
  const bin = process.argv[1];
  if (bin === undefined) throw new CommandError("cannot tell where the tack executable is to start `tack web`");
  const child = spawn(process.execPath, [bin, "web", "--no-open"], { cwd, detached: true, stdio: ["ignore", fd, fd] });
  closeSync(fd);
  child.unref();
  writeFileSync(join(dirname(log), "web.pid"), `${child.pid}\n`);
  let exited: number | null | undefined;
  child.on("exit", (code) => {
    exited = code;
  });
  const deadline = Date.now() + 180_000;
  while (Date.now() < deadline) {
    const text = existsSync(log) ? readFileSync(log, "utf8") : "";
    const link = /^dsh web: (\S+)$/mu.exec(text)?.[1];
    if (link !== undefined) return link;
    if (exited !== undefined) throw new CommandError(`\`tack web\` exited (code ${exited}) before serving; see ${log}`);
    await new Promise((settle) => setTimeout(settle, 500));
  }
  throw new CommandError(`\`tack web\` did not print its launch link within 3 minutes; see ${log}`);
}

export const defaultWebClientDeps = (): WebClientDeps => ({
  fetch: globalThis.fetch,
  env: process.env,
  cwd: process.cwd(),
  startWeb,
  sleep: (ms) => new Promise((settle) => setTimeout(settle, ms)),
});
