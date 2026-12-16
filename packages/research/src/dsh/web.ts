/** Owner-only mount for molab's run page, static build and streaming reads. */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import type { MolabClientOptions } from "../molab/client.js";

const mount = "/molab";
interface WebContext {
  connection: {
    admit(request: IncomingMessage): { rejection: number } | { peer: { principal: { kind: string } } };
  };
  webServer: {
    register(route: { kind: "prefix"; path: string; handler(req: IncomingMessage, res: ServerResponse): Promise<void> }): () => void;
  };
  effect(start: () => () => void, label: string): unknown;
}

export function mountMolab(ctx: WebContext, { url, token }: MolabClientOptions) {
  const base = url.replace(/\/+$/, "");
  ctx.effect(() => ctx.webServer.register({
    kind: "prefix",
    path: mount,
    async handler(req, res) {
      const admission = ctx.connection.admit(req);
      if ("rejection" in admission || admission.peer.principal.kind !== "owner") {
        res.writeHead("rejection" in admission ? admission.rejection : 403).end();
        return;
      }
      if (req.method !== "GET" && req.method !== "HEAD") {
        res.writeHead(405).end();
        return;
      }
      const { pathname, search } = new URL(req.url!, "http://localhost");
      const path = pathname.slice(mount.length);
      if (!path.startsWith("/") || path.startsWith("//")) {
        res.writeHead(400).end();
        return;
      }
      // The mounted HTML and standalone index load the same hashed build.
      const target = base + (path.startsWith("/embed/") ? "/mounted.html" : path) + search;
      // Workbench links leave the embed and use molab's own browser session.
      if (!/^\/(embed|static|api|monaco)\//.test(path)) {
        res.writeHead(302, { location: target }).end();
        return;
      }
      const controller = new AbortController();
      res.on("close", () => controller.abort());
      try {
        const headers = new Headers();
        if (token) headers.set("authorization", "Bearer " + token);
        if (req.headers.range) headers.set("range", req.headers.range);
        if (req.headers.accept) headers.set("accept", req.headers.accept);
        const remote = await fetch(target, { method: req.method, headers, redirect: "error", signal: controller.signal });
        for (const key of ["content-type", "content-disposition", "content-range", "accept-ranges"]) {
          const value = remote.headers.get(key);
          if (value) res.setHeader(key, value);
        }
        res.setHeader("cache-control", "private, no-store");
        res.setHeader("x-content-type-options", "nosniff");
        res.setHeader("content-security-policy", "frame-ancestors 'self'" + (path.startsWith("/api/") ? "; sandbox" : ""));
        res.statusCode = remote.status;
        if (remote.body) await pipeline(Readable.fromWeb(remote.body), res);
        else res.end();
      } catch {
        if (!res.headersSent) res.writeHead(502);
        res.end();
      }
    },
  }), "tack-research: molab web");
}
export type WebBinding = (names: ["webServer", "connection"], bind: (ctx: WebContext) => void) => unknown;
