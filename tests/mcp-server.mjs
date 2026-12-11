#!/usr/bin/env node
/**
 * A stdio MCP server for tests, on the official SDK: `echo` returns its text;
 * `secret` returns FAKE_MCP_TOKEN as the server process received it, so a test
 * can see a key reach the server through Tack's credential store.
 */
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";

const server = new McpServer({ name: "tack-test", version: "1.0.0" });
server.registerTool("echo", { description: "Echo the text back", inputSchema: { text: z.string() } }, async ({ text }) => ({ content: [{ type: "text", text: `echo: ${text}` }] }));
server.registerTool("secret", { description: "Report the token this server was started with" }, async () => ({
  content: [{ type: "text", text: `token=${process.env.FAKE_MCP_TOKEN ?? "(none)"}` }],
}));
await server.connect(new StdioServerTransport());
