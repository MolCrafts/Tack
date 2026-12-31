import { describe, expect, it } from "@rstest/core";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { discoverWeb, login, readAuth, type WebClientDeps, type WebConnection, webApi } from "../../packages/devkit/src/web-client.js";

const connection = { origin: "http://127.0.0.1:1", cookie: "c" } as WebConnection;
/** A server whose first answer is a closed connection. */
function flaky() {
  const calls: string[] = [];
  const fetch = async (_url: unknown, init?: RequestInit) => {
    calls.push(init?.method ?? "GET");
    if (calls.length === 1) throw new TypeError("fetch failed");
    return Response.json({ ok: true });
  };
  return { calls, deps: { fetch } as unknown as WebClientDeps };
}

describe("webApi", () => {
  it("asks once more when a read finds the connection closed", async () => {
    const { calls, deps } = flaky();
    expect(await webApi(deps, connection, "/x")).toEqual({ ok: true });
    expect(calls).toEqual(["GET", "GET"]);
  });

  it("never sends an action twice", async () => {
    const { calls, deps } = flaky();
    await expect(webApi(deps, connection, "/x", { body: { action: "start" } })).rejects.toThrow("fetch failed");
    expect(calls).toEqual(["POST"]);
  });
});

describe("the saved logins", () => {
  const home = () => mkdtempSync(join(tmpdir(), "tack-auth-"));
  const accepts = (async () => new Response(null, { status: 302, headers: { "set-cookie": "owner=1; Path=/" } })) as unknown as typeof fetch;

  it("are written whole, for the owner only, and the last login is the default", async () => {
    const dir = home();
    await Promise.all([1, 2].map((port) => login(dir, accepts, `http://w:${port}/?token=t`)));
    await login(dir, accepts, "http://w:3/?token=t");
    expect(readAuth(dir)).toMatchObject({ default: "http://w:3", origins: { "http://w:3": { cookie: "owner=1" } } });
    expect(statSync(join(dir, "agent-auth.json")).mode & 0o777).toBe(0o600);
    expect(readdirSync(dir)).toEqual(["agent-auth.json"]);
  });

  it("need the token of the launch link", async () => {
    const dir = home();
    await expect(login(dir, accepts, "http://w:1/")).rejects.toMatchObject({ code: "token-missing" });
    await expect(login(dir, (async () => new Response("home")) as unknown as typeof fetch, "http://w:1/?token=old")).rejects.toMatchObject({ code: "login-refused" });
    expect(existsSync(join(dir, "agent-auth.json"))).toBe(false);
  });

  it("are set aside when they cannot be read, never written over", async () => {
    for (const broken of ["{\"default\": \"http://w:1\", \"orig", "[]", "{\"origins\":{\"http://w:1\":{}}}"]) {
      const dir = home(), warned: string[] = [];
      writeFileSync(join(dir, "agent-auth.json"), broken);
      expect(readAuth(dir, (text) => warned.push(text))).toEqual({ origins: {} });
      expect(readFileSync(join(dir, "agent-auth.json.bad"), "utf8")).toBe(broken);
      expect(warned.join("")).toContain("agent-auth.json.bad");
    }
  });

  it("stay as they are when a running tack web is found through its instance file", async () => {
    const dir = home();
    await login(dir, accepts, "http://far:1/?token=t");
    mkdirSync(join(dir, "web", "instances"), { recursive: true });
    writeFileSync(join(dir, "web", "instances", `${process.pid}.json`), JSON.stringify({ pid: process.pid, origin: "http://here:2", launchUrl: "http://here:2/?token=t", startedAt: "2026" }));
    expect(await discoverWeb(dir, accepts)).toEqual({ origin: "http://here:2", cookie: "owner=1" });
    expect(readAuth(dir)).toEqual({ default: "http://far:1", origins: { "http://far:1": { cookie: "owner=1" } } });
  });
});
