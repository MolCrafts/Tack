/**
 * Commands contributed by plugins: `tack <name> ...`.
 *
 * A plugin declares them in its package.json:
 *
 *   "tack": { "commands": { "taskforge": { "description": "...", "module": "./lib/command.js" } } }
 *
 * and the module exports `run(argv, context)`, returning an exit code (or
 * nothing for 0). Tack finds commands by reading manifests only, without
 * booting a profile: its own packages (its dependencies) and every plugin
 * installed in a profile under the Tack home. The command runs in the `tack`
 * process with everything after its name as `argv`; its options and help are
 * its own. Tack-shaped: no runtime imports.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";

/** What a command receives besides its arguments. */
export interface PluginCommandContext {
  /** The Tack home (`$TACK_HOME` or `~/.tack`). */
  home: string;
  /** The running Tack version. */
  tackVersion: string;
  /** The command's own name, as typed after `tack`. */
  command: string;
  out(text: string): void;
  err(text: string): void;
}

export interface PluginCommand {
  name: string;
  description: string;
  /** The package that contributes it, and where it is installed. */
  packageName: string;
  packageDir: string;
  /** The module path inside the package. */
  module: string;
  /** "tack" for Tack's own packages, else the profile it is installed in. */
  source: string;
}

export interface CommandDiscovery {
  commands: PluginCommand[];
  /** Declarations that were not admitted, one sentence each. */
  problems: string[];
}

/** `tack <name>`: lowercase words joined by hyphens. */
export const COMMAND_NAME = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/u;

interface Manifest {
  name?: string;
  dependencies?: Record<string, string>;
  tack?: { commands?: unknown };
}

function readManifest(path: string): Manifest | undefined {
  try {
    return JSON.parse(readFileSync(path, "utf8")) as Manifest;
  } catch {
    return undefined;
  }
}

/** The command declarations of one installed package, checked; problems are appended. */
export function declaredCommands(packageDir: string, source: string, problems: string[]): PluginCommand[] {
  const manifest = readManifest(join(packageDir, "package.json"));
  const declared = manifest?.tack?.commands;
  if (manifest === undefined || declared === undefined) return [];
  const packageName = manifest.name ?? packageDir;
  if (typeof declared !== "object" || declared === null || Array.isArray(declared)) {
    problems.push(`${packageName}: tack.commands must map command names to {description, module}`);
    return [];
  }
  const out: PluginCommand[] = [];
  for (const [name, value] of Object.entries(declared)) {
    const spec = value as { description?: unknown; module?: unknown };
    if (!COMMAND_NAME.test(name)) {
      problems.push(`${packageName}: command "${name}" is not a valid name (lowercase words joined by hyphens)`);
      continue;
    }
    if (typeof spec !== "object" || spec === null || typeof spec.module !== "string" || spec.module.trim() === "") {
      problems.push(`${packageName}: command "${name}" needs a module path`);
      continue;
    }
    const module = resolve(packageDir, spec.module);
    if (isAbsolute(spec.module) || relative(packageDir, module).startsWith("..")) {
      problems.push(`${packageName}: command "${name}" module must be inside the package`);
      continue;
    }
    out.push({ name, description: typeof spec.description === "string" ? spec.description : "", packageName, packageDir, module: spec.module, source });
  }
  return out;
}

/** Tack's own packages: the dependencies of Tack's manifest, resolved from its install. */
function tackPackages(installAnchor: string): string[] {
  const manifest = readManifest(installAnchor);
  const require = createRequire(installAnchor);
  const dirs: string[] = [];
  for (const name of Object.keys(manifest?.dependencies ?? {})) {
    try {
      dirs.push(dirname(require.resolve(`${name}/package.json`)));
    } catch {
      // A package that does not export its manifest declares no commands.
    }
  }
  return dirs;
}

/** Plugins installed in each profile under the Tack home, by profile name. */
function profilePackages(home: string): { profile: string; dir: string }[] {
  const root = join(home, "profiles");
  if (!existsSync(root)) return [];
  const out: { profile: string; dir: string }[] = [];
  for (const profile of readdirSync(root, { withFileTypes: true }).filter((entry) => entry.isDirectory()).map((entry) => entry.name).sort()) {
    const manifest = readManifest(join(root, profile, "package.json"));
    for (const name of Object.keys(manifest?.dependencies ?? {}).sort()) {
      const dir = join(root, profile, "node_modules", name);
      if (existsSync(join(dir, "package.json"))) out.push({ profile, dir });
    }
  }
  return out;
}

/**
 * Every plugin command Tack can run. Tack's own packages come first, then
 * profiles in name order; the same package installed twice counts once. A
 * name that is a core command, or that two packages both declare, is refused
 * (and reported) rather than guessed.
 */
export function discoverCommands(home: string, installAnchor: string, reserved: readonly string[]): CommandDiscovery {
  const problems: string[] = [];
  const seenPackages = new Set<string>();
  const candidates: PluginCommand[] = [];
  const sources = [...tackPackages(installAnchor).map((dir) => ({ profile: "tack", dir })), ...profilePackages(home)];
  for (const { profile, dir } of sources) {
    const declared = declaredCommands(dir, profile, problems);
    const packageName = declared[0]?.packageName;
    if (packageName === undefined || seenPackages.has(packageName)) continue;
    seenPackages.add(packageName);
    candidates.push(...declared);
  }
  const byName = new Map<string, PluginCommand[]>();
  for (const command of candidates) byName.set(command.name, [...(byName.get(command.name) ?? []), command]);
  const commands: PluginCommand[] = [];
  for (const [name, providers] of byName) {
    if (reserved.includes(name)) {
      problems.push(`${providers.map((item) => item.packageName).join(", ")}: "${name}" is a Tack command; the plugin's command is not available`);
      continue;
    }
    if (providers.length > 1) {
      problems.push(`"${name}" is declared by ${providers.map((item) => `${item.packageName} (${item.source})`).join(" and ")}; remove one to use it`);
      continue;
    }
    commands.push(providers[0]!);
  }
  return { commands: commands.sort((a, b) => a.name.localeCompare(b.name)), problems };
}

/** Load the command's module and run it; returns the exit code. */
export async function runPluginCommand(command: PluginCommand, argv: readonly string[], context: PluginCommandContext): Promise<number> {
  const loaded = (await import(pathToFileURL(resolve(command.packageDir, command.module)).href)) as { run?: unknown };
  if (typeof loaded.run !== "function") throw new Error(`tack: ${command.packageName} declares "${command.name}" but ${command.module} exports no run(argv, context)`);
  const code = await (loaded.run as (argv: string[], context: PluginCommandContext) => unknown)([...argv], context);
  return typeof code === "number" ? code : 0;
}
