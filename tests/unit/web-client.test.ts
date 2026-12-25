import { describe, expect, it } from "@rstest/core";
import { type WebClientDeps, type WebConnection, webApi } from "../../packages/devkit/src/web-client.js";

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
