import { expect, it } from "@rstest/core";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import { mountMolab } from "../../packages/research/src/dsh/web.ts";

it("admits only owners and sends the configured bearer only upstream", async () => {
  const upstream = createServer((req, res) => {
    res.setHeader("Set-Cookie", "upstream=private");
    res.end(JSON.stringify({ url: req.url, bearer: req.headers.authorization === "Bearer test-value", cookie: req.headers.cookie }));
  });
  const host = createServer();
  const origin = (server: typeof host) => "http://127.0.0.1:" + (server.address() as AddressInfo).port;
  upstream.listen(0, "127.0.0.1");
  await once(upstream, "listening");
  let kind = "guest";
  mountMolab({
    connection: { admit: () => ({ peer: { principal: { kind } } }) },
    effect: (start) => start(),
    webServer: { register({ handler }) {
      host.on("request", handler);
      return () => host.off("request", handler);
    } },
  }, { url: origin(upstream), token: "test-value" });
  host.listen(0,"127.0.0.1");
  await once(host, "listening");
  try {
    const url = origin(host) + "/molab/api/workspace/runs?limit=1";
    expect((await fetch(url)).status).toBe(403);
    kind = "owner";
    expect((await fetch(url, {method:"POST"})).status).toBe(405);
    const response = await fetch(url, {headers:{cookie:"host=private"}});
    expect(response.headers.has("set-cookie")).toBe(false);
    expect(response.headers.get("content-security-policy")).toContain("frame-ancestors 'self'");
    expect(await response.json()).toEqual({url:"/api/workspace/runs?limit=1",bearer:true});
  } finally {
    host.close();
    upstream.close();
  }
});
