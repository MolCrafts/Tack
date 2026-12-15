/**
 * The tool bridge (spec §4.3): the plugins' registered tools, served to one
 * harness session over MCP (streamable HTTP, stateless) on 127.0.0.1. Codex and
 * Claude Code both speak MCP, so they see the same tools with the same names,
 * descriptions and parameter schemas. The URL carries a random path segment,
 * so only the session it was handed to can reach it.
 */
import { randomBytes, randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server as HttpServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { HarnessEvent, ToolDefinition } from "./types.js";

/** The MCP server name sessions see the plugin tools under. */
export const BRIDGE_SERVER_NAME = "tack";

export interface ToolBridge {
  readonly url: string;
  /** Point events at the session once its id is known. */
  bind(sessionId: string, emit: (event: HarnessEvent) => void): void;
  close(): Promise<void>;
}

/** Model-facing text for a tool's value: the tool's own renderer, else JSON. */
export function renderValue(tool: ToolDefinition, args: unknown, value: unknown): string {
  const render = tool.output?.render as ((args: unknown, value: unknown) => readonly { type: string; text?: string }[]) | undefined;
  if (render !== undefined) {
    const blocks = render(args, value);
    const text = blocks.map((block) => block.text ?? "").join("\n");
    if (text !== "") return text;
  }
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

/** Serve `tools()` (read on every call, so late registrations are seen) until closed. */
export async function startBridge(tools: () => readonly ToolDefinition[]): Promise<ToolBridge> {
  const secret = randomBytes(16).toString("hex");
  const path = `/mcp/${secret}`;
  let sessionId = "";
  let emit: (event: HarnessEvent) => void = () => {};
  const inflight = new Set<AbortController>();

  const mcp = (): Server => {
    const server = new Server({ name: BRIDGE_SERVER_NAME, version: "1" }, { capabilities: { tools: {} } });
    server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: tools().map((tool) => ({ name: tool.name, description: tool.description, inputSchema: tool.parameters as { type: "object" } })),
    }));
    server.setRequestHandler(CallToolRequestSchema, async (request, extra) => {
      const tool = tools().find((candidate) => candidate.name === request.params.name);
      const callId = randomUUID();
      if (tool === undefined) return { content: [{ type: "text", text: `No tool named ${request.params.name}.` }], isError: true };
      const args = request.params.arguments ?? {};
      emit({ type: "tool.before", sessionId, tool: tool.name, callId, arguments: args, source: "plugin" });
      const abort = new AbortController();
      inflight.add(abort);
      const onAbort = (): void => abort.abort(extra.signal.reason);
      extra.signal.addEventListener("abort", onAbort, { once: true });
      try {
        const value = await tool.execute(args as never, { signal: abort.signal, sessionId });
        emit({ type: "tool.after", sessionId, tool: tool.name, callId, ok: true, source: "plugin" });
        return { content: [{ type: "text", text: renderValue(tool, args, value) }], structuredContent: isRecord(value) ? value : undefined };
      } catch (error) {
        emit({ type: "tool.after", sessionId, tool: tool.name, callId, ok: false, source: "plugin" });
        return { content: [{ type: "text", text: error instanceof Error ? error.message : String(error) }], isError: true };
      } finally {
        extra.signal.removeEventListener("abort", onAbort);
        inflight.delete(abort);
      }
    });
    return server;
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    if (req.url?.split("?")[0] !== path) {
      res.writeHead(404).end();
      return;
    }
    const server = mcp();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
    res.on("close", () => {
      void transport.close();
      void server.close();
    });
    await server.connect(transport);
    await transport.handleRequest(req, res);
  };

  const http: HttpServer = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      if (!res.headersSent) res.writeHead(500, { "content-type": "text/plain" });
      res.end(error instanceof Error ? error.message : String(error));
    });
  });
  await new Promise<void>((resolve, reject) => {
    http.once("error", reject);
    http.listen(0, "127.0.0.1", () => resolve());
  });
  const { port } = http.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}${path}`,
    bind(id, listener) {
      sessionId = id;
      emit = listener;
    },
    async close() {
      for (const abort of inflight) abort.abort(new Error("session closed"));
      http.closeAllConnections();
      await new Promise<void>((resolve) => http.close(() => resolve()));
    },
  };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
