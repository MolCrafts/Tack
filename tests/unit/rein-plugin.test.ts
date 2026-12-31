import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { FileStore } from "../../packages/rein/src/core/store.ts";
import { apply, CREDENTIAL_NAMES, domainSpec, secretResolver } from "../../packages/rein/src/index.ts";
import { botConfig } from "../rein-harness.ts";

// DSH storage (rc.2 and rc.5): units and tables must match this.
const UNIT_NAME_RE = /^[a-z][a-z0-9_]*$/;

describe("plugin storage domain", () => {
  it("uses unit and table names the DSH storage backends accept", () => {
    const spec = domainSpec() as { name: string; tables: Record<string, unknown> };
    expect(spec.name).toMatch(UNIT_NAME_RE);
    for (const table of Object.keys(spec.tables)) expect(table).toMatch(UNIT_NAME_RE);
  });
});


describe("GitHub secrets", () => {
  it("reads secrets from the files the config names, else the credential store, never the environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rein-secrets-"));
    writeFileSync(join(dir, "token"), "ghp_from_file\n");
    chmodSync(join(dir, "token"), 0o600);
    const config = botConfig(dir, { github: { tokenFile: join(dir, "token"), appId: 42 } });
    expect(config.github).toEqual({ tokenFile: join(dir, "token"), appId: "42" });

    const asked: string[] = [];
    const store = { resolve: async (ref: string) => (asked.push(ref), ref === CREDENTIAL_NAMES.privateKey ? { value: "PEM" } : undefined) };
    process.env.REIN_GITHUB_WEBHOOK_SECRET = "from-env";
    try {
      const secrets = secretResolver(config.github, (name) => (name === "credentials" ? store : undefined));
      expect(await secrets("token")).toBe("ghp_from_file");
      expect(await secrets("appId")).toBe("42");
      expect(await secrets("privateKey")).toBe("PEM");
      expect(await secrets("webhookSecret")).toBeUndefined();
      expect(asked).toEqual(["REIN_GITHUB_PRIVATE_KEY", "REIN_GITHUB_WEBHOOK_SECRET"]);
    } finally {
      delete process.env.REIN_GITHUB_WEBHOOK_SECRET;
    }
    writeFileSync(join(dir, "token"), "ghp_rotated");
    expect(await secretResolver(config.github, () => undefined)("token")).toBe("ghp_rotated");
    await expect(secretResolver({ tokenFile: join(dir, "missing") }, () => undefined)("token")).rejects.toThrow(/cannot read .*missing: ENOENT/);
  });

  it("takes only file paths for secrets, absolute or under ~", () => {
    expect(botConfig("/s", { github: { tokenFile: "~/.config/rein/gh-token" } }).github.tokenFile).toBe(join(homedir(), ".config/rein/gh-token"));
    expect(() => botConfig("/s", { github: { tokenFile: "gh-token" } })).toThrow(/absolute path/);
    expect(() => botConfig("/s", { github: { token: "ghp_inline" } })).toThrow(/secrets go in files/);
    expect(() => botConfig("/s", { github: { appId: "abc" } })).toThrow(/appId must be a number/);
  });
});

describe("plugin apply (fake DSH host)", () => {
  function host() {
    const seen = { disposers: [] as (() => unknown)[], tools: [] as { name: string; output: unknown }[], routes: [] as Record<string, unknown>[], web: [] as Record<string, unknown>[], opened: [] as unknown[], warned: [] as string[] };
    const services: Record<string, unknown> = {
      tools: { register: (t: { name: string; output: unknown }) => (seen.tools.push(t), () => {}) },
      connection: { fetch: { register: (r: Record<string, unknown>) => (seen.routes.push(r), async () => {}) } },
      webServer: { register: (r: Record<string, unknown>) => (seen.web.push(r), () => {}) },
      storageDomain: {
        open: async (spec: unknown) => {
          seen.opened.push(spec);
          const store = new FileStore();
          return { global: store.global, table: (n: "tasks") => store[n], close: () => store.close() };
        },
      },
    };
    const started: Promise<unknown>[] = [];
    const ctx = {
      effect: (execute: () => unknown) => {
        const made = Promise.resolve(execute()).then((dispose) => void seen.disposers.push(dispose as () => unknown));
        started.push(made);
      },
      inject: (names: string[], callback: (c: unknown) => void) => callback({ ...ctx, ...Object.fromEntries(names.map((n) => [n, services[n]])) }),
      get: (n: string) => services[n],
      on: () => {},
      logger: { info: () => {}, warn: (message: string) => void seen.warned.push(message), error: () => {} },
    };
    return { ctx, seen, ready: async () => { for (let i = 0; i < started.length; i++) await started[i]; } };
  }

  it("does nothing on GitHub until the bot is switched on, and says where its settings go", async () => {
    const { ctx, seen, ready } = host();
    apply(ctx as never, undefined);
    apply(ctx as never, { repos: ["acme/demo"], auth: "app" });
    await ready();
    expect(seen).toMatchObject({ tools: [], routes: [], web: [], opened: [], disposers: [] });
    expect(seen.warned).toEqual([expect.stringMatching(/repos, auth are settings of the GitHub bot.*`bot:`.*the bot is off/)]);
  });

  it("opens its domain, registers tools, the owner API and the webhook route, and stops cleanly", async () => {
    const { ctx, seen, ready } = host();
    apply(ctx as never, { bot: { enabled: true, stateDir: mkdtempSync(join(tmpdir(), "rein-plugin-")), repos: ["acme/demo"], pollIntervalMs: 0, tickMs: 60_000 } });
    await ready();
    expect((seen.opened[0] as { name: string }).name).toBe("rein_bot");
    expect(seen.tools.map((t) => t.name)).toEqual(["rein_status", "rein_control", "rein_enqueue"]);
    expect(seen.tools.every((t) => t.output !== undefined)).toBe(true);
    expect(seen.routes[0]).toMatchObject({ path: "/api/rein", methods: ["GET", "POST"], requestBody: "buffered" });
    expect(seen.web[0]).toMatchObject({ kind: "exact", path: "/rein/github" });
    const response = await (seen.routes[0]!.fetch as (r: Request) => Promise<Response>)(new Request("http://h/api/rein"));
    expect(await response.json()).toMatchObject({ paused: false, tasks: [] });
    for (const dispose of seen.disposers.reverse()) await dispose();
  });
});
