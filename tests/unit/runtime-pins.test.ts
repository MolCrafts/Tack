/**
 * The pins a runtime upgrade has to move together: every workspace manifest
 * names DSH at one exact version, and the vendored Codex protocol (one copy, in
 * `@tack/harness`) is the one generated from the Codex release that is installed.
 */
import { describe, expect, it } from "@rstest/core";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { join, relative } from "node:path";
import { REPO_ROOT, readJson } from "../helpers.js";

const EXACT_VERSION = /^\d+\.\d+\.\d+(-[0-9A-Za-z.]+)?$/;
const FIELDS = ["dependencies", "peerDependencies", "devDependencies", "optionalDependencies"] as const;

type Manifest = Partial<Record<(typeof FIELDS)[number], Record<string, string>>>;

/** Every workspace manifest, from the root manifest's `<dir>/*` workspace globs. */
function manifests(): string[] {
  const { workspaces } = readJson<{ workspaces: string[] }>(join(REPO_ROOT, "package.json"));
  return workspaces
    .map((glob) => glob.replace(/\/\*$/, ""))
    .flatMap((group) => readdirSync(join(REPO_ROOT, group)).map((entry) => join(REPO_ROOT, group, entry, "package.json")))
    .filter((path) => existsSync(path));
}

/** `[manifest, package, range]` for every `@deepseek-ai/*` dependency of a workspace. */
function runtimePins(): [string, string, string][] {
  return manifests().flatMap((path) => {
    const manifest = readJson<Manifest>(path);
    return FIELDS.flatMap((field) =>
      Object.entries(manifest[field] ?? {})
        .filter(([name]) => name.startsWith("@deepseek-ai/"))
        .map(([name, range]): [string, string, string] => [relative(REPO_ROOT, path), name, range]),
    );
  });
}

describe("runtime pins", () => {
  it("pins every runtime package exactly, and every DSH package to one version", () => {
    const pins = runtimePins();
    expect(new Set(pins.map(([manifest]) => manifest)).size).toBeGreaterThan(3);
    expect(pins.filter(([, , range]) => !EXACT_VERSION.test(range))).toEqual([]);
    expect([...new Set(pins.filter(([, name]) => name.startsWith("@deepseek-ai/dsh-")).map(([, , range]) => range))]).toHaveLength(1);
  });

  it("vendors the app-server protocol of the installed Codex release", () => {
    const vendored = readFileSync(join(REPO_ROOT, "packages", "harness", "src", "codex", "protocol", "VERSION"), "utf8").trim();
    expect(readJson<{ version: string }>(join(REPO_ROOT, "node_modules", "@openai", "codex", "package.json")).version).toBe(vendored);
  });
});
