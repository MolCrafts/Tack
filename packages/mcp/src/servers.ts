/**
 * The MCP server file, `$TACK_HOME/mcp.json`: one entry per server, shared by
 * every Tack profile. Read by the plugin at boot and edited by `tack mcp`.
 * Imports nothing of the runtime.
 *
 *   {
 *     "servers": {
 *       "github": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-github"],
 *                   "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": { "credential": "GITHUB_TOKEN" } } },
 *       "docs":   { "url": "https://example.org/mcp",
 *                   "headers": { "Authorization": { "credential": "DOCS_TOKEN", "prefix": "Bearer " } } }
 *     }
 *   }
 *
 * A secret value is a reference, never the secret itself: `{ "credential": REF }`
 * (Tack's credential store, `tack auth set REF`) or `{ "file": PATH }` (an
 * absolute or `~/` path, read and trimmed), each with an optional `prefix`.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join } from "node:path";

export const SERVERS_FILE = "mcp.json";

/** A value given as is, or a reference to a secret. */
export type Value = string | { credential: string; prefix?: string } | { file: string; prefix?: string };

interface Common {
  /** Per call timeout in milliseconds (the client's default when absent). */
  toolCallTimeoutMs?: number;
  /** Keep the entry but do not connect. */
  disabled?: boolean;
}

export interface StdioServer extends Common {
  command: string;
  args?: string[];
  env?: Record<string, Value>;
  cwd?: string;
}

export interface HttpServer extends Common {
  url: string;
  headers?: Record<string, Value>;
}

export type Server = StdioServer | HttpServer;

export interface ServersFile {
  servers: Record<string, Server>;
}

/** The server names DSH accepts as a tool namespace. */
export const NAME = /^[A-Za-z0-9_-]{1,32}$/;
/** Credential references the store accepts (environment-variable style names). */
const REF = /^[A-Za-z_][A-Za-z0-9_]*$/;

export const isHttp = (server: Server): server is HttpServer => "url" in server;

export function serversPath(tackHome: string): string {
  return join(tackHome, SERVERS_FILE);
}

function fail(path: string, message: string): never {
  throw new Error(`${path}: ${message}`);
}

function checkValue(where: string, value: unknown): Value {
  if (typeof value === "string") return value;
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(where, "must be a string, {credential}, or {file}");
  const entry = value as Record<string, unknown>;
  const keys = Object.keys(entry).filter((key) => key !== "prefix");
  if (entry.prefix !== undefined && typeof entry.prefix !== "string") fail(where, "prefix must be a string");
  const prefix = typeof entry.prefix === "string" ? { prefix: entry.prefix } : {};
  if (keys.length === 1 && keys[0] === "credential") {
    if (typeof entry.credential !== "string" || !REF.test(entry.credential)) fail(where, "credential must name a reference like GITHUB_TOKEN");
    return { credential: entry.credential, ...prefix };
  }
  if (keys.length === 1 && keys[0] === "file") {
    if (typeof entry.file !== "string" || !(isAbsolute(entry.file) || entry.file.startsWith("~/"))) fail(where, "file must be an absolute or ~/ path");
    return { file: entry.file, ...prefix };
  }
  return fail(where, "must be a string, {credential}, or {file}");
}

function checkMap(where: string, value: unknown): Record<string, Value> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(where, "must be an object");
  return Object.fromEntries(Object.entries(value as Record<string, unknown>).map(([key, item]) => [key, checkValue(`${where}.${key}`, item)]));
}

/** Validate one server entry; unknown fields are refused so a typo never goes unnoticed. */
export function checkServer(name: string, value: unknown): Server {
  const where = `servers.${name}`;
  if (!NAME.test(name)) fail(where, "the name must match [A-Za-z0-9_-]{1,32}");
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(where, "must be an object");
  const raw = value as Record<string, unknown>;
  const common: Common = {};
  if (raw.toolCallTimeoutMs !== undefined) {
    if (typeof raw.toolCallTimeoutMs !== "number" || !Number.isInteger(raw.toolCallTimeoutMs) || raw.toolCallTimeoutMs < 1) fail(where, "toolCallTimeoutMs must be a positive integer");
    common.toolCallTimeoutMs = raw.toolCallTimeoutMs;
  }
  if (raw.disabled !== undefined) {
    if (typeof raw.disabled !== "boolean") fail(where, "disabled must be true or false");
    common.disabled = raw.disabled;
  }
  const allowed = (keys: string[]) => {
    const unknown = Object.keys(raw).filter((key) => ![...keys, "toolCallTimeoutMs", "disabled"].includes(key));
    if (unknown.length > 0) fail(where, `unknown field ${unknown.join(", ")}`);
  };
  if ("url" in raw) {
    allowed(["url", "headers"]);
    if (typeof raw.url !== "string" || !/^https?:\/\//.test(raw.url)) fail(where, "url must be an http(s) URL");
    return { url: raw.url, ...(raw.headers !== undefined && { headers: checkMap(`${where}.headers`, raw.headers) }), ...common };
  }
  allowed(["command", "args", "env", "cwd"]);
  if (typeof raw.command !== "string" || raw.command.trim() === "") fail(where, "needs a command (stdio) or a url (HTTP)");
  if (raw.args !== undefined && (!Array.isArray(raw.args) || raw.args.some((arg) => typeof arg !== "string"))) fail(where, "args must be a list of strings");
  if (raw.cwd !== undefined && (typeof raw.cwd !== "string" || !(isAbsolute(raw.cwd) || raw.cwd.startsWith("~/")))) fail(where, "cwd must be an absolute or ~/ path");
  return {
    command: raw.command,
    ...(raw.args !== undefined && { args: raw.args as string[] }),
    ...(raw.env !== undefined && { env: checkMap(`${where}.env`, raw.env) }),
    ...(raw.cwd !== undefined && { cwd: raw.cwd as string }),
    ...common,
  };
}

export function parseServers(text: string, path = SERVERS_FILE): ServersFile {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(`${path}: not valid JSON (${error instanceof Error ? error.message : String(error)})`, { cause: error });
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) fail(path, "must be an object with a servers map");
  const raw = value as Record<string, unknown>;
  const unknown = Object.keys(raw).filter((key) => key !== "servers");
  if (unknown.length > 0) fail(path, `unknown field ${unknown.join(", ")}`);
  const servers = raw.servers ?? {};
  if (typeof servers !== "object" || servers === null || Array.isArray(servers)) fail(path, "servers must be an object");
  return { servers: Object.fromEntries(Object.entries(servers).map(([name, server]) => [name, checkServer(name, server)])) };
}

/** The file's servers; an absent file is no servers. */
export function readServers(tackHome: string): ServersFile {
  const path = serversPath(tackHome);
  if (!existsSync(path)) return { servers: {} };
  return parseServers(readFileSync(path, "utf8"), path);
}

export function writeServers(tackHome: string, file: ServersFile): void {
  const path = serversPath(tackHome);
  mkdirSync(dirname(path), { recursive: true });
  const temp = `${path}.${process.pid}.tmp`;
  writeFileSync(temp, `${JSON.stringify(file, null, 2)}\n`);
  renameSync(temp, path);
}

/** The credential references a server needs. */
export function credentialRefs(server: Server): string[] {
  const values = Object.values((isHttp(server) ? server.headers : server.env) ?? {});
  return values.flatMap((value) => (typeof value === "object" && "credential" in value ? [value.credential] : []));
}

export const expandHome = (path: string): string => (path.startsWith("~/") ? join(homedir(), path.slice(2)) : path);

/** Reads one credential reference; undefined while it is not configured. */
export type CredentialReader = (ref: string) => Promise<string | undefined>;

async function resolveValue(where: string, value: Value, credential: CredentialReader): Promise<string> {
  if (typeof value === "string") return value;
  const prefix = value.prefix ?? "";
  if ("credential" in value) {
    const secret = await credential(value.credential);
    if (secret === undefined || secret === "") throw new Error(`${where}: credential ${value.credential} is not set (tack auth set ${value.credential})`);
    return prefix + secret;
  }
  const path = expandHome(value.file);
  if (!existsSync(path)) throw new Error(`${where}: key file ${value.file} does not exist`);
  const secret = readFileSync(path, "utf8").trim();
  if (secret === "") throw new Error(`${where}: key file ${value.file} is empty`);
  return prefix + secret;
}

async function resolveMap(where: string, map: Record<string, Value> | undefined, credential: CredentialReader): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  for (const [key, value] of Object.entries(map ?? {})) out[key] = await resolveValue(`${where}.${key}`, value, credential);
  return out;
}

/** One server as DSH's MCP client takes it, secrets read now. */
export type ClientConfig =
  | { transport: "stdio"; serverName: string; command: string; args: string[]; env: Record<string, string>; cwd?: string; toolCallTimeoutMs?: number }
  | { transport: "streamable-http"; serverName: string; url: string; headers: Record<string, string>; toolCallTimeoutMs?: number };

export async function clientConfig(name: string, server: Server, credential: CredentialReader): Promise<ClientConfig> {
  const timeout = server.toolCallTimeoutMs !== undefined ? { toolCallTimeoutMs: server.toolCallTimeoutMs } : {};
  if (isHttp(server)) {
    return { transport: "streamable-http", serverName: name, url: server.url, headers: await resolveMap(`servers.${name}.headers`, server.headers, credential), ...timeout };
  }
  return {
    transport: "stdio",
    serverName: name,
    command: server.command,
    args: server.args ?? [],
    env: await resolveMap(`servers.${name}.env`, server.env, credential),
    ...(server.cwd !== undefined && { cwd: expandHome(server.cwd) }),
    ...timeout,
  };
}
