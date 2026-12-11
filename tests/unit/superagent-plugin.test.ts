import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "@rstest/core";
import { parseConfig } from "../../packages/superagent/src/config.ts";
import { FileStore } from "../../packages/superagent/src/core/store.ts";
import { apply, CREDENTIAL_NAMES, domainSpec, secretResolver } from "../../packages/superagent/src/index.ts";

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
    const dir = mkdtempSync(join(tmpdir(), "superagent-secrets-"));
    writeFileSync(join(dir, "token"), "ghp_from_file\n");
    chmodSync(join(dir, "token"), 0o600);
    const config = parseConfig({ stateDir: dir, github: { tokenFile: join(dir, "token"), appId: 42 } });
    expect(config.github).toEqual({ tokenFile: join(dir, "token"), appId: "42" });

    const asked: string[] = [];
    const store = { resolve: async (ref: string) => (asked.push(ref), ref === CREDENTIAL_NAMES.privateKey ? { value: "PEM" } : undefined) };
    process.env.SUPERAGENT_GITHUB_WEBHOOK_SECRET = "from-env";
    try {
      const secrets = secretResolver(config.github, (name) => (name === "credentials" ? store : undefined));
      expect(await secrets("token")).toBe("ghp_from_file");
      expect(await secrets("appId")).toBe("42");
      expect(await secrets("privateKey")).toBe("PEM");
      expect(await secrets("webhookSecret")).toBeUndefined();
      expect(asked).toEqual(["SUPERAGENT_GITHUB_PRIVATE_KEY", "SUPERAGENT_GITHUB_WEBHOOK_SECRET"]);
    } finally {
      delete process.env.SUPERAGENT_GITHUB_WEBHOOK_SECRET;
    }
    writeFileSync(join(dir, "token"), "ghp_rotated");
    expect(await secretResolver(config.github, () => undefined)("token")).toBe("ghp_rotated");
    await expect(secretResolver({ tokenFile: join(dir, "missing") }, () => undefined)("token")).rejects.toThrow(/cannot read .*missing: ENOENT/);
  });

  it("takes only file paths for secrets, absolute or under ~", () => {
    expect(parseConfig({ stateDir: "/s", github: { tokenFile: "~/.config/tack/gh-token" } }).github.tokenFile).toBe(join(homedir(), ".config/tack/gh-token"));
    expect(() => parseConfig({ stateDir: "/s", github: { tokenFile: "gh-token" } })).toThrow(/absolute path/);
    expect(() => parseConfig({ stateDir: "/s", github: { token: "ghp_inline" } })).toThrow(/secrets go in files/);
    expect(() => parseConfig({ stateDir: "/s", github: { appId: "abc" } })).toThrow(/appId must be a number/);
  });
});

describe("plugin apply (fake DSH host)", () => {
  it("opens its domain, registers tools, the owner API and the webhook route, and stops cleanly", async () => {
    const disposers: (() => unknown)[] = [];
    const tools: { name: string; output: unknown }[] = [];
    const routes: Record<string, unknown>[] = [];
    const web: Record<string, unknown>[] = [];
    const opened: unknown[] = [];
    const services: Record<string, unknown> = {
      tools: { register: (t: { name: string; output: unknown }) => (tools.push(t), () => {}) },
      connection: { fetch: { register: (r: Record<string, unknown>) => (routes.push(r), async () => {}) } },
      webServer: { register: (r: Record<string, unknown>) => (web.push(r), () => {}) },
    };
    const ctx = {
      ...services,
      storageDomain: {
        open: async (spec: unknown) => {
          opened.push(spec);
          const store = new FileStore();
          return { global: store.global, table: (n: "tasks") => store[n], close: () => store.close() };
        },
      },
      effect: (execute: () => () => unknown) => void disposers.push(execute()),
      inject: (names: string[], callback: (c: unknown) => void) => callback({ ...ctx, ...Object.fromEntries(names.map((n) => [n, services[n]])) }),
      get: (n: string) => services[n],
      logger: { info: () => {}, warn: () => {}, error: () => {} },
    };
    await apply(ctx as never, { stateDir: mkdtempSync(join(tmpdir(), "superagent-plugin-")), repos: ["acme/demo"], pollIntervalMs: 0, tickMs: 60_000 });
    expect((opened[0] as { name: string }).name).toBe("superagent");
    expect(tools.map((t) => t.name)).toEqual(["superagent_status", "superagent_control", "superagent_enqueue"]);
    expect(tools.every((t) => t.output !== undefined)).toBe(true);
    expect(routes[0]).toMatchObject({ path: "/api/superagent", methods: ["GET", "POST"], requestBody: "buffered" });
    expect(web[0]).toMatchObject({ kind: "exact", path: "/superagent/github" });
    const response = await (routes[0]!.fetch as (r: Request) => Promise<Response>)(new Request("http://h/api/superagent"));
    expect(await response.json()).toMatchObject({ paused: false, tasks: [] });
    for (const dispose of disposers.reverse()) await dispose();
  });
});
