/**
 * MCP servers through `tack mcp` and `@tack/mcp`: a server added with a key
 * held in Tack's credential store is started by DSH's own MCP client, its
 * tools reach the model as mcp__<server>__<tool>, a call returns the server's
 * result, and the key reaches the server without ever being in Tack's
 * environment or mcp.json. A disabled server contributes nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { contentText, FAKE_KEY, FAKE_KEY_ENV, type FakeModel, fakeProviderCommands, startFakeModel } from "../fake-model.js";
import { REPO_ROOT, spawnTack, tempHome } from "../helpers.js";

const SECRET = "mcp-test-secret-41";
const SERVER = join(REPO_ROOT, "tests", "mcp-server.mjs");

let home: string;
let workdir: string;
let model: FakeModel;

const tack = (args: string[], input?: string) => spawnTack(args, { home, cwd: workdir, ...(input !== undefined && { input }) });

beforeAll(async () => {
  home = tempHome();
  workdir = mkdtempSync(join(tmpdir(), "tack-mcp-work-"));
  model = await startFakeModel();
  for (const args of fakeProviderCommands(model)) expect((await tack(args)).code).toBe(0);
  expect((await tack(["auth", "set", FAKE_KEY_ENV], FAKE_KEY)).code).toBe(0);
});

afterAll(async () => {
  await model.close();
  rmSync(home, { recursive: true, force: true });
  rmSync(workdir, { recursive: true, force: true });
});

describe("tack mcp", () => {
  it("adds a server whose key is a credential reference, and reports the key's state", async () => {
    const added = await tack(["mcp", "add", "fake", "--env-credential", "FAKE_MCP_TOKEN=FAKE_MCP_REF", "--", process.execPath, SERVER]);
    expect(added.code, added.stderr).toBe(0);
    expect(added.stdout).toContain("tack auth set FAKE_MCP_REF");
    expect((await tack(["mcp", "list"])).stdout).toContain("FAKE_MCP_REF not set");
    expect((await tack(["auth", "set", "FAKE_MCP_REF"], SECRET)).code).toBe(0);
    expect((await tack(["mcp", "list"])).stdout).toMatch(/^fake {2}stdio {2}.*mcp-server\.mjs {2}\[FAKE_MCP_REF set\]$/m);
    expect((await tack(["auth", "status"])).stdout).toContain("FAKE_MCP_REF: set");
    const file = readFileSync(join(home, "mcp.json"), "utf8");
    expect(file).not.toContain(SECRET);
    expect(JSON.parse(file).servers.fake.env).toEqual({ FAKE_MCP_TOKEN: { credential: "FAKE_MCP_REF" } });
  });

  it("refuses a duplicate name, both or neither of command and --url, and secrets on the wrong kind of server", async () => {
    expect((await tack(["mcp", "add", "fake", "--", "true"])).code).toBe(1);
    expect((await tack(["mcp", "add", "x"])).code).not.toBe(0);
    expect((await tack(["mcp", "add", "x", "--url", "https://example.org/mcp", "--", "true"])).code).not.toBe(0);
    expect((await tack(["mcp", "add", "x", "--url", "https://example.org/mcp", "--env", "A=b"])).code).not.toBe(0);
    expect((await tack(["mcp", "add", "bad name", "--", "true"])).code).not.toBe(0);
  });

  it("gives the model the server's tools and returns their results, with the key read from the store", async () => {
    model.script([{ tool: "mcp__fake__secret", arguments: {} }, { tool: "mcp__fake__echo", arguments: { text: "hello" } }, { text: "done" }]);
    const before = model.agentRequests().length;
    const result = await tack(["run", "use the fake server"]);
    expect(result.code, result.stderr).toBe(0);
    const requests = model.agentRequests().slice(before);
    expect(requests[0]!.tools).toEqual(expect.arrayContaining(["mcp__fake__echo", "mcp__fake__secret"]));
    const toolText = (index: number) => contentText(requests[index]!.messages.filter((message) => message.role === "tool").at(-1)?.content);
    expect(toolText(1)).toContain(`token=${SECRET}`);
    expect(toolText(2)).toContain("echo: hello");
  });

  it("connects nothing for a disabled server, and removes a server", async () => {
    expect((await tack(["mcp", "disable", "fake"])).code).toBe(0);
    expect((await tack(["mcp", "list"])).stdout).toContain("fake (disabled)");
    model.script([{ text: "no tools" }]);
    const before = model.agentRequests().length;
    expect((await tack(["run", "anything"])).code).toBe(0);
    expect(model.agentRequests().slice(before)[0]!.tools.filter((name) => name.startsWith("mcp__fake__"))).toEqual([]);
    expect((await tack(["mcp", "remove", "fake"])).code).toBe(0);
    expect((await tack(["mcp", "list"])).stdout).toContain("no MCP servers");
  });
});
