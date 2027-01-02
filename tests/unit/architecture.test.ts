/**
 * The rules of AGENTS.md that a build cannot see: which packages import the
 * runtime, that harness SDKs stay in their two packages, that packages meet by
 * name, and that the table of packages names what is there. The lists are read
 * from AGENTS.md, so the document and the code change together.
 */
import { describe, expect, it } from "@rstest/core";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join, relative, resolve, sep } from "node:path";
import { REPO_ROOT } from "../helpers.js";

const AGENTS = readFileSync(join(REPO_ROOT, "AGENTS.md"), "utf8");
const withManifest = (group: string) => readdirSync(join(REPO_ROOT, group)).filter((name) => existsSync(join(REPO_ROOT, group, name, "package.json")));
const PACKAGES = withManifest("packages");
/** `import … from "x"`, `import "x"`, `import("x")`, `require("x")` and `require.resolve("x")`. */
const SPECIFIER = /(?:\bfrom|\bimport|\brequire(?:\.resolve)?)\s*\(?\s*["']([^"'\n]+)["']/gu;

interface Import {
  file: string;
  package: string;
  target: string;
}

const IMPORTS: Import[] = PACKAGES.flatMap((name) =>
  ["src", "client"].map((dir) => join(REPO_ROOT, "packages", name, dir)).filter((dir) => existsSync(dir)).flatMap((dir) =>
    readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((path) => /\.[cm]?[jt]sx?$/u.test(path)).flatMap((path) => {
      const file = join(dir, path);
      return [...readFileSync(file, "utf8").matchAll(SPECIFIER)].map(([, target]) => ({ file: relative(REPO_ROOT, file), package: name, target: target! }));
    })));

/** The text of the design rule that starts with this title. */
function rule(title: string): string {
  const start = AGENTS.indexOf(`- **${title}`);
  expect(start).toBeGreaterThan(0);
  const end = AGENTS.indexOf("\n- **", start + 1);
  return AGENTS.slice(start, end);
}

describe("the rules of AGENTS.md", () => {
  it("only the runtime adapters it names import the runtime, two of them from one directory", () => {
    const importers = IMPORTS.filter(({ target }) => target.startsWith("@deepseek-ai/"));
    const named = [...rule("Only Tack's runtime adapters import").matchAll(/`packages\/([a-z-]+)`(?:\s+\(`([a-z/]+)` only\))?/gu)].map(([, name, only]) => ({ name: name!, only }));
    expect(named.length).toBeGreaterThan(5);
    expect([...new Set(importers.map((row) => row.package))].sort()).toEqual(named.map(({ name }) => name).sort());
    for (const { name, only } of named.filter((row) => row.only !== undefined)) {
      expect(importers.filter((row) => row.package === name && !row.file.startsWith(join("packages", name, only!))).map((row) => row.file)).toEqual([]);
    }
  });

  it("a harness SDK is imported in @tack/harness and the two subagent providers only", () => {
    const others = IMPORTS.filter(({ target, package: name }) => /^@(anthropic-ai|openai)\//u.test(target) && !["harness", "codex", "claude"].includes(name));
    expect(others).toEqual([]);
  });

  it("no source reaches into another package by a relative path", () => {
    const shared = [join(REPO_ROOT, "scripts", "plugin-viewers") + sep, join(REPO_ROOT, "docs", "assets") + sep];
    const outside = IMPORTS.filter(({ file, package: name, target }) => {
      if (!target.startsWith(".")) return false;
      const path = resolve(REPO_ROOT, file, "..", target);
      const own = join(REPO_ROOT, "packages", name) + sep;
      return !path.startsWith(own) && !(file.startsWith(join("packages", name, "client")) && shared.some((dir) => path.startsWith(dir)));
    });
    expect(outside).toEqual([]);
  });

  it("the table names every package and bundle, and nothing that is gone", () => {
    const rows = AGENTS.split("\n").filter((line) => line.startsWith("| `"));
    const packages = rows.flatMap((line) => [...line.split("|")[1]!.matchAll(/`packages\/([a-z-]+)\/`/gu)].map(([, name]) => name!));
    expect(packages.sort()).toEqual([...PACKAGES].sort());
    const bundles = [...rows.find((line) => line.startsWith("| `bundles/`"))!.split("|")[2]!.split(":")[1]!.matchAll(/`([a-z-]+)`/gu)].map(([, name]) => name!);
    expect(bundles.sort()).toEqual(withManifest("bundles").sort());
  });
});
