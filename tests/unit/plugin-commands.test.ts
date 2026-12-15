/**
 * Plugin commands (`tack <name> ...`): found from manifests (Tack's own
 * packages and every profile's plugins), refused when a name is Tack's own or
 * two plugins share it, parsed with everything after the name handed to the
 * plugin, and run in-process through the module's run(argv, context).
 */
import { describe, expect, it } from "@rstest/core";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { coreCommandNames, helpText, parseTackArgs } from "../../packages/tack/src/cli.js";
import { discoverCommands, runPluginCommand } from "../../packages/tack/src/plugin-commands.js";
import { formatPluginList } from "../../packages/tack/src/plugin.js";

function writePackage(dir: string, manifest: Record<string, unknown>, files: Record<string, string> = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "package.json"), JSON.stringify({ version: "1.0.0", type: "module", exports: { "./package.json": "./package.json" }, ...manifest }));
  for (const [name, text] of Object.entries(files)) writeFileSync(join(dir, name), text);
}

/** A Tack home with one profile holding `plugins`, and a Tack install whose own dependencies are `own`. */
function fixture(plugins: Record<string, Record<string, unknown>>, own: Record<string, Record<string, unknown>> = {}): { home: string; anchor: string } {
  const root = mkdtempSync(join(tmpdir(), "tack-commands-"));
  const home = join(root, "home");
  const profile = join(home, "profiles", "default");
  writePackage(profile, { name: "dsh-profile-default", dependencies: Object.fromEntries(Object.keys(plugins).map((name) => [name, "1.0.0"])) });
  for (const [name, tack] of Object.entries(plugins)) {
    writePackage(join(profile, "node_modules", name), { name, tack }, { "command.js": "export function run(argv, context) { context.out(JSON.stringify({ argv, command: context.command }) + '\\n'); return argv.includes('--fail') ? 3 : undefined; }\n" });
  }
  const install = join(root, "install");
  writePackage(install, { name: "tack", dependencies: Object.fromEntries(Object.keys(own).map((name) => [name, "1.0.0"])) });
  for (const [name, tack] of Object.entries(own)) writePackage(join(install, "node_modules", name), { name, tack });
  return { home, anchor: join(install, "package.json") };
}

const cmd = (description: string) => ({ commands: { [description]: { description: `${description} things`, module: "./command.js" } } });

describe("plugin command discovery", () => {
  it("finds Tack's own packages and every profile's plugins, and refuses names it cannot give", () => {
    const { home, anchor } = fixture(
      {
        "plugin-greet": cmd("greet"),
        "plugin-clash-a": cmd("clash"),
        "plugin-clash-b": cmd("clash"),
        "plugin-core": cmd("doctor"),
        "plugin-bad": { commands: { "Bad Name": { module: "./command.js" }, outside: { module: "../x.js" }, nomodule: {} } },
        "plugin-none": { compat: ">=0.1.0" },
      },
      { "@tack/own": cmd("own") },
    );
    const found = discoverCommands(home, anchor, coreCommandNames());
    expect(found.commands.map((command) => [command.name, command.packageName, command.source])).toEqual([
      ["greet", "plugin-greet", "default"],
      ["own", "@tack/own", "tack"],
    ]);
    const problems = found.problems.join("\n");
    expect(problems).toMatch(/"clash" is declared by plugin-clash-a \(default\) and plugin-clash-b \(default\)/);
    expect(problems).toMatch(/plugin-core: "doctor" is a Tack command/);
    expect(problems).toMatch(/"Bad Name" is not a valid name/);
    expect(problems).toMatch(/"outside" module must be inside the package/);
    expect(problems).toMatch(/"nomodule" needs a module path/);
  });

  it("counts a package installed in two profiles once", () => {
    const { home, anchor } = fixture({ "plugin-greet": cmd("greet") });
    const other = join(home, "profiles", "supervise");
    writePackage(other, { name: "dsh-profile-supervise", dependencies: { "plugin-greet": "1.0.0" } });
    writePackage(join(other, "node_modules", "plugin-greet"), { name: "plugin-greet", tack: cmd("greet") });
    const found = discoverCommands(home, anchor, coreCommandNames());
    expect(found.commands.map((command) => command.name)).toEqual(["greet"]);
    expect(found.problems).toEqual([]);
  });

  it("parses everything after the name as the plugin's, lists it in help and in `tack plugin list`, and runs it in-process", async () => {
    const { home, anchor } = fixture({ "plugin-greet": cmd("greet") });
    const { commands } = discoverCommands(home, anchor, coreCommandNames());
    expect(parseTackArgs(["greet", "--help", "--profile", "x", "a"], commands)).toEqual({ mode: "command", name: "greet", args: ["--help", "--profile", "x", "a"] });
    expect(parseTackArgs(["greet"], commands)).toEqual({ mode: "command", name: "greet", args: [] });
    expect(() => parseTackArgs(["greet"])).toThrow();
    expect(helpText(commands)).toMatch(/greet \[args\.\.\.\]\s+greet things \[plugin-greet\]/);
    expect(formatPluginList([{ name: "plugin-greet", version: "1.0.0", bundle: true, enabled: true }], "0.9.0", commands)).toContain("commands: tack greet");
    let out = "";
    const context = { home, tackVersion: "0.9.0", command: "greet", out: (text: string) => void (out += text), err: () => {} };
    expect(await runPluginCommand(commands[0]!, ["hi", "--x"], context)).toBe(0);
    expect(JSON.parse(out)).toEqual({ argv: ["hi", "--x"], command: "greet" });
    expect(await runPluginCommand(commands[0]!, ["--fail"], context)).toBe(3);
  });
});
