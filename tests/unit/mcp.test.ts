/**
 * The MCP server file and `tack mcp add` arguments: what is accepted, what is
 * refused, and how key references become the values DSH's client receives.
 */
import { describe, expect, it } from "@rstest/core";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { clientConfig, credentialRefs, parseServers, readServers, writeServers } from "../../packages/mcp/src/servers.js";
import { serverFromArgs } from "../../packages/tack/src/mcp.js";

const store = (values: Record<string, string>) => async (ref: string) => values[ref];

describe("mcp.json", () => {
  it("accepts stdio and HTTP servers with literal, credential and file values", () => {
    const file = parseServers(JSON.stringify({
      servers: {
        github: { command: "npx", args: ["-y", "server-github"], env: { TOKEN: { credential: "GITHUB_TOKEN" }, MODE: "ro" }, cwd: "~/work" },
        docs: { url: "https://example.org/mcp", headers: { Authorization: { file: "/keys/docs", prefix: "Bearer " } }, toolCallTimeoutMs: 5000, disabled: true },
      },
    }));
    expect(credentialRefs(file.servers.github!)).toEqual(["GITHUB_TOKEN"]);
    expect(file.servers.docs).toMatchObject({ url: "https://example.org/mcp", disabled: true, toolCallTimeoutMs: 5000 });
  });

  it("refuses typos, bad names, inline secrets in reference form and relative paths", () => {
    const bad = (servers: unknown) => () => parseServers(JSON.stringify({ servers }));
    expect(bad({ x: { command: "a", envv: {} } })).toThrow(/unknown field envv/);
    expect(bad({ "a b": { command: "a" } })).toThrow(/name must match/);
    expect(bad({ x: {} })).toThrow(/needs a command/);
    expect(bad({ x: { url: "ftp://h" } })).toThrow(/http\(s\) URL/);
    expect(bad({ x: { command: "a", env: { K: { credential: "has-dash" } } } })).toThrow(/credential must name/);
    expect(bad({ x: { command: "a", env: { K: { file: "keys/k" } } } })).toThrow(/absolute or ~\//);
    expect(bad({ x: { command: "a", env: { K: { value: "s" } } } })).toThrow(/string, \{credential\}, or \{file\}/);
    expect(() => parseServers("{")).toThrow(/not valid JSON/);
    expect(() => parseServers(JSON.stringify({ servers: {}, extra: 1 }))).toThrow(/unknown field extra/);
  });

  it("reads keys when the client config is built, and names a missing one", async () => {
    const dir = mkdtempSync(join(tmpdir(), "tack-mcp-unit-"));
    const keyFile = join(dir, "key");
    writeFileSync(keyFile, "file-secret\n");
    const { servers } = parseServers(JSON.stringify({
      servers: {
        a: { command: "srv", env: { TOKEN: { credential: "REF" }, PLAIN: "x" } },
        b: { url: "https://h/mcp", headers: { Authorization: { file: keyFile, prefix: "Bearer " } }, toolCallTimeoutMs: 10 },
      },
    }));
    expect(await clientConfig("a", servers.a!, store({ REF: "s1" }))).toEqual({ transport: "stdio", serverName: "a", command: "srv", args: [], env: { TOKEN: "s1", PLAIN: "x" } });
    expect(await clientConfig("b", servers.b!, store({}))).toEqual({ transport: "streamable-http", serverName: "b", url: "https://h/mcp", headers: { Authorization: "Bearer file-secret" }, toolCallTimeoutMs: 10 });
    await expect(clientConfig("a", servers.a!, store({}))).rejects.toThrow(/credential REF is not set \(tack auth set REF\)/);
    const missing = parseServers(JSON.stringify({ servers: { c: { command: "srv", env: { K: { file: join(dir, "none") } } } } })).servers.c!;
    await expect(clientConfig("c", missing, store({}))).rejects.toThrow(/does not exist/);
  });

  it("round-trips through the file, and an absent file is no servers", () => {
    const home = mkdtempSync(join(tmpdir(), "tack-mcp-home-"));
    expect(readServers(home)).toEqual({ servers: {} });
    writeServers(home, { servers: { a: { command: "srv", env: { K: { credential: "REF" } } } } });
    expect(readServers(home).servers.a).toEqual({ command: "srv", env: { K: { credential: "REF" } } });
  });
});

describe("tack mcp add arguments", () => {
  it("builds a stdio server from the command after --, with key references", () => {
    expect(serverFromArgs("gh", ["npx", "-y", "server-github"], { envCredential: ["TOKEN=GITHUB_TOKEN"], env: ["MODE=ro"], timeout: "5000" })).toEqual({
      command: "npx", args: ["-y", "server-github"], env: { MODE: "ro", TOKEN: { credential: "GITHUB_TOKEN" } }, toolCallTimeoutMs: 5000,
    });
  });

  it("builds an HTTP server with a bearer key", () => {
    expect(serverFromArgs("docs", [], { url: "https://h/mcp", bearerCredential: "DOCS_TOKEN", header: ["X-Team=a"] })).toEqual({
      url: "https://h/mcp", headers: { "X-Team": "a", Authorization: { credential: "DOCS_TOKEN", prefix: "Bearer " } },
    });
  });

  it("refuses both or neither transport, options of the other kind, and malformed pairs", () => {
    expect(() => serverFromArgs("x", [], {})).toThrow(/either --url/);
    expect(() => serverFromArgs("x", ["srv"], { url: "https://h" })).toThrow(/either --url/);
    expect(() => serverFromArgs("x", [], { url: "https://h", env: ["A=b"] })).toThrow(/apply to a command server/);
    expect(() => serverFromArgs("x", ["srv"], { bearerCredential: "R" })).toThrow(/apply to a --url server/);
    expect(() => serverFromArgs("x", ["srv"], { env: ["A"] })).toThrow(/NAME=VALUE/);
    expect(() => serverFromArgs("x", ["srv"], { timeout: "soon" })).toThrow(/toolCallTimeoutMs/);
  });
});
