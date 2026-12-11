/**
 * `@tack/mcp`: the MCP servers of `$TACK_HOME/mcp.json` (see `servers.ts`).
 * For each enabled server it reads the referenced keys from Tack's credential
 * store or key files, then loads DSH's own `@deepseek-ai/dsh-mcp-client` as a
 * child plugin with that configuration: tools appear as
 * `mcp__<server>__<tool>`, and connection, reconnects and tool updates are the
 * client's. Keys are read at boot and live only in the child's memory; a
 * server whose key is missing is skipped with a warning, the others still run.
 *
 * @module @tack/mcp
 */
import { homedir } from "node:os";
import { join } from "node:path";
import * as McpClient from "@deepseek-ai/dsh-mcp-client";
import { credentialRef } from "@deepseek-ai/dsh-credentials";
import { clientConfig, readServers, serversPath, type CredentialReader, type ServersFile } from "./servers.js";

export const name = "tack-mcp";

export interface Config {
  /** The Tack home holding mcp.json (default: the runtime's home, i.e. TACK_HOME or ~/.tack). */
  home?: string;
}

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

interface Ctx {
  get(service: string): unknown;
  plugin(plugin: unknown, config?: unknown): unknown;
  logger: Logger;
}

interface CredentialStore {
  resolve(ref: unknown): Promise<{ value: string } | undefined>;
}

export function tackHome(config: Config = {}): string {
  return config.home ?? (process.env.DSH_HOME?.trim() || process.env.TACK_HOME?.trim() || join(homedir(), ".tack"));
}

/**
 * Services: `tools` (and `mcpResources`/`systemPrompt` when present) for DSH's
 * client, and `credentials` for keys. Declared statically so the row waits for
 * them; a profile without a credential store has no `credentials` row anyway.
 */
export const inject: string[] = [...new Set([...McpClient.inject, "credentials"])];

export async function apply(ctx: Ctx, config: Config = {}): Promise<void> {
  const home = tackHome(config);
  let file: ServersFile;
  try {
    file = readServers(home);
  } catch (error) {
    ctx.logger.warn(`mcp: ${message(error)}; no MCP server is connected`);
    return;
  }
  const store = ctx.get("credentials") as CredentialStore | undefined;
  const credential: CredentialReader = async (ref) => {
    if (store === undefined) throw new Error(`the credential store is not available to read ${ref}`);
    return (await store.resolve(credentialRef(ref)))?.value;
  };
  // DSH's client, applied once per server on this plugin's context: its
  // effects (the connection, the tools, the server name) are this plugin's, so
  // they go when the row goes, and this apply returns only after every server's
  // first connection and tool discovery, so the first turn sees the tools. A
  // server that cannot start is logged by the client and holds up nothing else.
  await Promise.all(Object.entries(file.servers).filter(([, entry]) => entry.disabled !== true).map(async ([server, entry]) => {
    let resolved: McpClient.Config;
    try {
      resolved = McpClient.Config(await clientConfig(server, entry, credential));
    } catch (error) {
      ctx.logger.warn(`mcp: server ${server} skipped: ${message(error)} (${serversPath(home)})`);
      return;
    }
    try {
      await McpClient.apply(ctx as never, resolved);
    } catch (error) {
      ctx.logger.warn(`mcp: server ${server} did not start: ${message(error)}`);
    }
  }));
}

const message = (error: unknown): string => (error instanceof Error ? error.message : String(error));
