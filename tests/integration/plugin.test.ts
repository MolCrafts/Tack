/**
 * M3 exit criterion: a third-party capability is packaged, installed,
 * disabled, enabled, and removed without modifying the Tack repository.
 */
import { afterAll, beforeAll, describe, expect, it } from "@rstest/core";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import { packEchoPlugin, spawnTack, tempHome, type PackedPlugin } from "../helpers.js";

let home: string;
let example: PackedPlugin;

beforeAll(() => {
  home = tempHome();
  example = packEchoPlugin();
});

afterAll(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(example.dir, { recursive: true, force: true });
});

const tools = async () => {
  const result = await spawnTack(["doctor", "--tools"], { home });
  expect(result.code).toBe(0);
  return result.stdout.split("\n").filter(Boolean);
};

const plugins = async () => {
  const result = await spawnTack(["plugin", "list"], { home });
  expect(result.code).toBe(0);
  return result.stdout;
};

describe("plugin lifecycle", () => {
  it("does not have the tool before install", async () => {
    expect(await tools()).not.toContain(example.tool);
  });

  it("installs a packed plugin and enables it", async () => {
    const result = await spawnTack(["plugin", "add", example.tarball], { home });
    expect(result.code).toBe(0);
    const list = await plugins();
    expect(list).toContain(`${example.name}@${example.version}`);
    expect(list).toContain("enabled");
    expect(list).toContain("(compatible)");
    expect(await tools()).toContain(example.tool);
  });

  it("disables without uninstalling", async () => {
    expect((await spawnTack(["plugin", "disable", example.name], { home })).code).toBe(0);
    expect(await plugins()).toContain("disabled");
    expect(await tools()).not.toContain(example.tool);
    expect(existsSync(join(home, "profiles", "default", "node_modules", example.name, "package.json"))).toBe(true);
  });

  it("re-enables", async () => {
    expect((await spawnTack(["plugin", "enable", example.name], { home })).code).toBe(0);
    expect(await tools()).toContain(example.tool);
  });

  it("refuses to disable a bundle from the profile template", async () => {
    const result = await spawnTack(["plugin", "disable", "@tack/base"], { home });
    expect(result.code).toBe(1);
  });

  it("removes the plugin", async () => {
    expect((await spawnTack(["plugin", "remove", example.name], { home })).code).toBe(0);
    expect(await plugins()).not.toContain(example.name);
    expect(existsSync(join(home, "profiles", "default", "node_modules", example.name))).toBe(false);
    expect(await tools()).not.toContain(example.tool);
  });
});
