/**
 * `tack mcp`: the MCP servers every profile connects to, kept in
 * `$TACK_HOME/mcp.json` (the `@tack/mcp` plugin reads it at boot). Keys are
 * referenced, never stored here: a credential (`tack auth set REF`) or a key
 * file. Tack-shaped: no runtime imports.
 */
import { existsSync } from "node:fs";
import {
  checkServer,
  credentialRefs,
  expandHome,
  isHttp,
  readServers,
  serversPath,
  writeServers,
  type Server,
  type Value,
} from "@tack/mcp/servers";
import type { Runtime } from "./runtime/dsh.js";
import type { Io } from "./models.js";

export type McpInvocation =
  | { mode: "mcp"; action: "list" }
  | { mode: "mcp"; action: "add"; name: string; server: Server }
  | { mode: "mcp"; action: "remove" | "enable" | "disable"; name: string };

/** The options of `tack mcp add`, as commander collects them. */
export interface AddOptions {
  url?: string;
  cwd?: string;
  timeout?: string;
  env?: string[];
  envCredential?: string[];
  envFile?: string[];
  header?: string[];
  headerCredential?: string[];
  headerFile?: string[];
  bearerCredential?: string;
  bearerFile?: string;
}

function pairs(flag: string, items: string[] | undefined, value: (text: string) => Value): Record<string, Value> {
  const out: Record<string, Value> = {};
  for (const item of items ?? []) {
    const eq = item.indexOf("=");
    if (eq <= 0 || eq === item.length - 1) throw new Error(`tack: ${flag} takes NAME=VALUE, got "${item}"`);
    out[item.slice(0, eq)] = value(item.slice(eq + 1));
  }
  return out;
}

/** Build and validate one server entry from `tack mcp add` arguments. */
export function serverFromArgs(name: string, command: string[], options: AddOptions): Server {
  const http = options.url !== undefined;
  if (http === command.length > 0) throw new Error("tack: give either --url <endpoint> or a command after `--`, e.g. tack mcp add github -- npx -y @modelcontextprotocol/server-github");
  const timeout = options.timeout !== undefined ? { toolCallTimeoutMs: Number(options.timeout) } : {};
  let raw: Record<string, unknown>;
  if (http) {
    if ([options.env, options.envCredential, options.envFile, options.cwd].some((item) => item !== undefined)) throw new Error("tack: --env*, --cwd apply to a command server, not --url");
    const headers = {
      ...pairs("--header", options.header, (text) => text),
      ...pairs("--header-credential", options.headerCredential, (text) => ({ credential: text })),
      ...pairs("--header-file", options.headerFile, (text) => ({ file: text })),
      ...(options.bearerCredential !== undefined && { Authorization: { credential: options.bearerCredential, prefix: "Bearer " } }),
      ...(options.bearerFile !== undefined && { Authorization: { file: options.bearerFile, prefix: "Bearer " } }),
    };
    raw = { url: options.url, ...(Object.keys(headers).length > 0 && { headers }), ...timeout };
  } else {
    if ([options.header, options.headerCredential, options.headerFile, options.bearerCredential, options.bearerFile].some((item) => item !== undefined)) {
      throw new Error("tack: --header* and --bearer-* apply to a --url server");
    }
    const env = {
      ...pairs("--env", options.env, (text) => text),
      ...pairs("--env-credential", options.envCredential, (text) => ({ credential: text })),
      ...pairs("--env-file", options.envFile, (text) => ({ file: text })),
    };
    raw = { command: command[0], ...(command.length > 1 && { args: command.slice(1) }), ...(Object.keys(env).length > 0 && { env }), ...(options.cwd !== undefined && { cwd: options.cwd }), ...timeout };
  }
  try {
    return checkServer(name, raw);
  } catch (error) {
    throw new Error(`tack: ${error instanceof Error ? error.message : String(error)}`, { cause: error });
  }
}

function describe(server: Server): string {
  if (isHttp(server)) return server.url;
  return [server.command, ...(server.args ?? [])].join(" ");
}

function fileRefs(server: Server): string[] {
  const values = Object.values((isHttp(server) ? server.headers : server.env) ?? {});
  return values.flatMap((value) => (typeof value === "object" && "file" in value ? [value.file] : []));
}

const RESTART = "Restart running Tack hosts (tack web) to apply.\n";

export async function runMcpAction(runtime: Runtime, invocation: McpInvocation, io: Io): Promise<number> {
  const file = readServers(runtime.home);
  switch (invocation.action) {
    case "list": {
      const names = Object.keys(file.servers).sort();
      if (names.length === 0) {
        io.out(`no MCP servers (${serversPath(runtime.home)}); add one with \`tack mcp add\`\n`);
        return 0;
      }
      const refs = [...new Set(names.flatMap((name) => credentialRefs(file.servers[name]!)))];
      const status = new Map((refs.length > 0 ? await runtime.credentialStatus(refs) : []).map((item) => [item.ref, item.configured]));
      for (const name of names) {
        const server = file.servers[name]!;
        const keys = [
          ...credentialRefs(server).map((ref) => `${ref} ${status.get(ref) ? "set" : "not set"}`),
          ...fileRefs(server).map((path) => `${path} ${existsSync(expandHome(path)) ? "present" : "missing"}`),
        ];
        io.out(`${name}${server.disabled ? " (disabled)" : ""}  ${isHttp(server) ? "http" : "stdio"}  ${describe(server)}${keys.length > 0 ? `  [${keys.join(", ")}]` : ""}\n`);
      }
      return 0;
    }
    case "add": {
      if (file.servers[invocation.name] !== undefined) {
        io.err(`tack: MCP server "${invocation.name}" already exists; remove it first\n`);
        return 1;
      }
      writeServers(runtime.home, { servers: { ...file.servers, [invocation.name]: invocation.server } });
      io.out(`added MCP server ${invocation.name}; its tools appear as mcp__${invocation.name}__<tool>\n`);
      const refs = credentialRefs(invocation.server);
      for (const status of refs.length > 0 ? await runtime.credentialStatus(refs) : []) {
        if (!status.configured) io.out(`credential ${status.ref} is not set: printf %s "$KEY" | tack auth set ${status.ref}\n`);
      }
      io.out(RESTART);
      return 0;
    }
    case "remove":
    case "enable":
    case "disable": {
      const server = file.servers[invocation.name];
      if (server === undefined) {
        io.err(`tack: no MCP server "${invocation.name}"\n`);
        return 1;
      }
      const servers = { ...file.servers };
      if (invocation.action === "remove") delete servers[invocation.name];
      else {
        const { disabled: _disabled, ...rest } = server;
        servers[invocation.name] = invocation.action === "disable" ? { ...rest, disabled: true } : rest;
      }
      writeServers(runtime.home, { servers });
      io.out(`${invocation.action === "remove" ? "removed" : `${invocation.action}d`} MCP server ${invocation.name}\n`);
      io.out(RESTART);
      return 0;
    }
  }
}
