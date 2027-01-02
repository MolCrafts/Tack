/**
 * The Tack runtime, currently backed by DeepSeek Harness (DSH).
 *
 * This is the only module in Tack that imports `@deepseek-ai/*`. Everything it
 * exports is Tack-shaped; no runtime types leak out. All DSH imports are
 * dynamic so the home binding below runs before any runtime module loads.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { brokenTemplate, reconcileTemplateBundles } from "../profiles.js";
import { bootProfile, closeHostPlane } from "./boot.js";
import * as models from "./models.js";
import type { ModelSelection, ProviderModels, ProviderRoute } from "./models.js";
import { bundledPnpm, readTackCompat, type PluginRecord } from "./plugins.js";

export type { PluginRecord } from "./plugins.js";
export type { ModelSelection, ProviderModels, ProviderRoute } from "./models.js";

/** The runtime reads only this variable for its home; Tack maps TACK_HOME onto it. */
const RUNTIME_HOME_ENV = "DSH_HOME";
/** Diagnostic prefix handed to runtime helpers. */
const BIN_NAME = "tack";
/** Directory under the Tack home holding profiles (the runtime's own layout). */
const PROFILES_DIR = "profiles";
/** Root config the runtime mounts a profile tree over; always an empty entry list. */
const PROFILE_ROOT_FILENAME = "cordis.yml";
const PROFILE_ROOT_CONFIG = `# Tack profile root: an empty entry list. The tree is composed from the
# bundles in package.json and cordis.patch.yml. Edit cordis.patch.yml, not this file.
[]
`;

/**
 * The package.json whose node_modules chain carries every runtime bundle. This
 * file is lib/runtime/dsh.js after build, so the anchor is two levels up.
 * Computed with path functions on purpose: the bundler rewrites
 * `new URL(..., import.meta.url)` into a copied asset.
 */
export const INSTALL_ANCHOR = resolve(dirname(fileURLToPath(import.meta.url)), "..", "..", "package.json");

const RUNTIME_BUNDLE_BASE = "@deepseek-ai/dsh-base";
const RUNTIME_BUNDLE_HEADLESS = "@deepseek-ai/dsh-headless";
const RUNTIME_BUNDLE_WEB = "@deepseek-ai/dsh-web-app";
/** Tack's occupants for DSH's public browser brand slots. */
const TACK_BUNDLE_UI = "@tack/ui";
/** Built-in DSH plugin: owner-only `attach.*` Remote methods for coding agents that drive a web host. */
const TACK_BUNDLE_ATTACH = "@tack/attach";
/** DSH's published Claude Code plugin: its tool. Its provider gives way to `@tack/claude` (TACK_BUNDLE_SUBAGENTS). */
const RUNTIME_BUNDLE_CLAUDE = "@deepseek-ai/dsh-subagent-claude-code";
/** Tack's Codex provider over the official app-server protocol, behind DSH's `subagent_codex` tool. */
const TACK_BUNDLE_CODEX = "@tack/codex";
const TACK_BUNDLE_BASE = "@tack/base";
const TACK_BUNDLE_RUN = "@tack/run";
const TACK_BUNDLE_SUPERVISE = "@tack/supervise";
const TACK_BUNDLE_RESEARCH = "@tack/research-profile";
const TACK_BUNDLE_RESEARCH_RUN = "@tack/research-run";
/** Tack policy over the subagent providers (its own Claude Code provider, waiting on jobs). */
const TACK_BUNDLE_SUBAGENTS = "@tack/subagents";
/** Spur on DSH's workflow engine, run on those providers, with the Spur panel and `tack spur`. */
const TACK_BUNDLE_SPUR = "@tack/spur";
/** Hone: single-component iterative optimization with frontier, shared board, immutable verifier, and `tack hone`. */
const TACK_BUNDLE_HONE = "@tack/hone";
/** MCP servers from $TACK_HOME/mcp.json, each through DSH's own MCP client; every profile. */
const TACK_BUNDLE_MCP = "@tack/mcp";
/** The one writer of molab Plans (`lab_plan_*`); every profile. */
const TACK_BUNDLE_LAB = "@tack/lab";
/** Who called what, when and for how long, in one SQLite file, and the Footage panel; every profile. */
const TACK_BUNDLE_FOOTAGE = "@tack/footage";
/** Tack's one route to compute (molq to the registered cluster), its ledger and `tack compute`; long-lived (web) profiles only. */
const TACK_BUNDLE_COMPUTE = "@tack/compute";
/** The read-only reviewer: a subagent provider Spur's review step and conversations ask; its GitHub bot is off until a deployment patch enables it. */
const TACK_BUNDLE_REIN = "@tack/rein";
const TACK_BUNDLE_TASKFORGE = "@tack/taskforge";
/** The main harness: the session's agent runs on Codex or Claude Code (routes codex/…, claude-code/…), not DSH's router. */
const TACK_BUNDLE_MAIN = "@tack/main";
/** One-shot subagent providers, after the app bundles and before Tack policy; then rein, which reviews, and spur, which runs on them all. */
const RUNTIME_AGENT_PLUGINS = [RUNTIME_BUNDLE_CLAUDE, TACK_BUNDLE_CODEX, TACK_BUNDLE_MAIN, TACK_BUNDLE_SUBAGENTS, TACK_BUNDLE_REIN, TACK_BUNDLE_SPUR, TACK_BUNDLE_HONE];

/**
 * Tack profile templates: the ordered bundle stack each named profile starts
 * from. Template bundles are managed by Tack: on load, a template profile's
 * list is reconciled to the template, keeping user-added bundles after it.
 */
export const PROFILE_TEMPLATES: Readonly<Record<string, readonly string[]>> = {
  default: [RUNTIME_BUNDLE_BASE, RUNTIME_BUNDLE_HEADLESS, TACK_BUNDLE_BASE, TACK_BUNDLE_RUN, ...RUNTIME_AGENT_PLUGINS, TACK_BUNDLE_FOOTAGE, TACK_BUNDLE_MCP, TACK_BUNDLE_LAB],
  /** DSH's browser shell with Tack's base policy and brand occupants. */
  web: [RUNTIME_BUNDLE_BASE, RUNTIME_BUNDLE_WEB, TACK_BUNDLE_BASE, TACK_BUNDLE_UI, TACK_BUNDLE_ATTACH, ...RUNTIME_AGENT_PLUGINS, TACK_BUNDLE_FOOTAGE, TACK_BUNDLE_MCP, TACK_BUNDLE_LAB, TACK_BUNDLE_COMPUTE, TACK_BUNDLE_TASKFORGE],
  /** `tack run` as a supervisor: it reads and answers, and the official subagent plugins do the workspace work. */
  supervise: [RUNTIME_BUNDLE_BASE, RUNTIME_BUNDLE_HEADLESS, TACK_BUNDLE_BASE, TACK_BUNDLE_RUN, ...RUNTIME_AGENT_PLUGINS, TACK_BUNDLE_FOOTAGE, TACK_BUNDLE_MCP, TACK_BUNDLE_LAB, TACK_BUNDLE_SUPERVISE],
  /**
   * `tack web --profile research`: Molab-bound research. Web-based because approving compute
   * needs an answerer and waiting on it needs the schedule service, both web-host rows.
   */
  research: [RUNTIME_BUNDLE_BASE, RUNTIME_BUNDLE_WEB, TACK_BUNDLE_BASE, TACK_BUNDLE_UI, TACK_BUNDLE_ATTACH, ...RUNTIME_AGENT_PLUGINS, TACK_BUNDLE_FOOTAGE, TACK_BUNDLE_MCP, TACK_BUNDLE_LAB, TACK_BUNDLE_COMPUTE, TACK_BUNDLE_RESEARCH],
  /** `tack run --profile research-run`: the molab tools on the headless stack, for reading and recording. */
  "research-run": [RUNTIME_BUNDLE_BASE, RUNTIME_BUNDLE_HEADLESS, TACK_BUNDLE_BASE, TACK_BUNDLE_RUN, ...RUNTIME_AGENT_PLUGINS, TACK_BUNDLE_FOOTAGE, TACK_BUNDLE_MCP, TACK_BUNDLE_LAB, TACK_BUNDLE_RESEARCH_RUN],
};

/**
 * What the rows a template bundle inserts do in a host-plane boot, the short one behind `tack model`, `tack auth` or `tack doctor`:
 * `host` rows stay (routes, credentials, policy), `app` rows are off (they serve, watch or write), and `tools` rows are on only
 * to list the tools. Every bundle of every template is here (tests/unit/profiles.test.ts); a bundle the user added stays on.
 */
export const HOST_PLANE: Readonly<Record<string, "host" | "app" | "tools">> = {
  [RUNTIME_BUNDLE_BASE]: "host",
  [RUNTIME_BUNDLE_HEADLESS]: "app",
  [RUNTIME_BUNDLE_WEB]: "app",
  [RUNTIME_BUNDLE_CLAUDE]: "host",
  [TACK_BUNDLE_BASE]: "host",
  [TACK_BUNDLE_MAIN]: "host",
  [TACK_BUNDLE_CODEX]: "host",
  [TACK_BUNDLE_SUBAGENTS]: "host",
  [TACK_BUNDLE_SUPERVISE]: "host",
  [TACK_BUNDLE_RUN]: "app",
  [TACK_BUNDLE_UI]: "app",
  [TACK_BUNDLE_ATTACH]: "app",
  [TACK_BUNDLE_FOOTAGE]: "app",
  [TACK_BUNDLE_REIN]: "app",
  [TACK_BUNDLE_TASKFORGE]: "app",
  [TACK_BUNDLE_RESEARCH]: "app",
  [TACK_BUNDLE_RESEARCH_RUN]: "app",
  [TACK_BUNDLE_SPUR]: "tools",
  [TACK_BUNDLE_HONE]: "tools",
  [TACK_BUNDLE_COMPUTE]: "tools",
  [TACK_BUNDLE_LAB]: "tools",
  [TACK_BUNDLE_MCP]: "tools",
};
/** The one row of the research bundles that is on when tools are inspected: `tack doctor` proves that it activates. */
const INSPECTED_APP_ROW = "tack-molplot";
/** Subagent provider and tool rows in app-classified bundles (`@tack/rein`) that belong on the tool plane without booting the bot. */
const TOOL_APP_ROWS = new Set(["subagent-rein", "tool-subagent-rein"]);

/** The runtime module behind every agent preset row. */
const AGENT_PRESET_MODULE = "@deepseek-ai/dsh-agent-preset";

/** Credentials are shared by every profile; this profile's host plane serves the store. */
const CREDENTIAL_PROFILE = "default";

/** Row ids every Tack composition must carry; absence means the runtime cannot serve. */
export const REQUIRED_ROW_IDS: readonly string[] = ["agent-loop", "system-prompt"];

export interface SkippedBundle {
  packageName: string;
  reason: string;
}

/** A profile Tack refuses to boot; its message is for the user. */
class ProfileError extends Error {}

export interface ProfileInfo {
  name: string;
  dir: string;
  /** Ordered bundle names from the profile manifest. */
  bundles: string[];
  /** Bundles that actually contributed a layer, in order. */
  layers: string[];
  skipped: SkippedBundle[];
  /** Why the profile cannot boot: bundles of its own template were skipped. */
  broken?: string;
}

export interface BootOptions {
  patchFiles: readonly string[];
  args: readonly string[];
  /** A model for this run only; saved settings are not touched. */
  model?: ModelSelection;
}

/** Whether a profile can answer: its default model and that provider's key. */
export interface Readiness {
  model: string;
  /** Credential reference holding the provider's key, when Tack knows it. */
  keyRef?: string;
  keySet: boolean;
  keySource?: string;
}

/** The built-in provider route and the reference its key is read from. */
const DEFAULT_PROVIDER_KEYS: Readonly<Record<string, string>> = { "deepseek-official": "DEEPSEEK_API_KEY" };
/** @tack/main's routes: Codex and Claude Code on their own logins. */
const NATIVE_LOGIN_ROUTES: ReadonlySet<string> = new Set(["codex", "claude-code"]);

/** A subagent provider row: which backend, and the config it runs with. */
export interface SubagentRow {
  id: string;
  kind: "codex" | "claude-code" | "spawn";
  config: Record<string, unknown>;
}

const SUBAGENT_PACKAGES: Readonly<Record<string, SubagentRow["kind"]>> = {
  "@tack/codex": "codex",
  "@tack/claude": "claude-code",
  "@deepseek-ai/dsh-subagent-spawn-in-process": "spawn",
};

/** Walk an entry tree (groups and nested plugin lists) for enabled subagent provider rows. */
export function findSubagentRows(entries: readonly { id: string; name: string; config?: unknown; disabled?: boolean | null }[]): SubagentRow[] {
  const rows: SubagentRow[] = [];
  const visit = (list: readonly unknown[]): void => {
    for (const item of list) {
      if (item === null || typeof item !== "object") continue;
      const entry = item as { id?: unknown; name?: unknown; config?: unknown; disabled?: unknown };
      if (entry.disabled === true) continue;
      const kind = typeof entry.name === "string" ? SUBAGENT_PACKAGES[entry.name] : undefined;
      const config = entry.config !== null && typeof entry.config === "object" && !Array.isArray(entry.config) ? (entry.config as Record<string, unknown>) : {};
      if (kind !== undefined && typeof entry.id === "string") rows.push({ id: entry.id, kind, config });
      if (Array.isArray(entry.config)) visit(entry.config);
      else if (Array.isArray(config.plugins)) visit(config.plugins);
    }
  };
  visit(entries);
  return rows;
}

export interface CredentialStatus {
  ref: string;
  configured: boolean;
  source?: string;
}

export interface PluginCommandResult {
  exitCode: number;
  /** Packages the runtime refused as incompatible with its version. */
  incompatible: { name: string; version: string }[];
  /** Diagnostics file for a failed run. */
  logPath?: string;
}

export interface Runtime {
  /** Runtime implementation name and version, for diagnostics. */
  readonly name: string;
  readonly version: string;
  readonly home: string;
  /** The package manager Tack bundles for plugin installs. */
  readonly packageManager: { name: string; version: string };
  profileDir(name: string): string;
  /** Load a profile, creating it from its template on first use. */
  ensureProfile(name: string): ProfileInfo;
  listProfiles(): ProfileInfo[];
  /** Row ids of the composed tree (bundle layers then the profile's own patch layer). */
  composeRowIds(name: string): string[];
  /** The composed configuration as an annotated YAML document. */
  renderDump(name: string, patchFiles: readonly string[]): string;
  /** Boot a profile and hand process lifetime to the app it mounts. */
  boot(name: string, options: BootOptions): Promise<void>;
  /** Whether an error is a runtime startup failure whose message is user-facing. */
  isStartupError(error: unknown): error is Error;
  /** Install or remove plugin packages in a profile; new bundles are enabled automatically. */
  pluginCommand(name: string, verb: "add" | "remove", specs: readonly string[]): Promise<PluginCommandResult>;
  listPlugins(name: string): PluginRecord[];
  /** Enable or disable an installed bundle without reinstalling it. */
  setPluginEnabled(name: string, pluginName: string, enabled: boolean): Promise<void>;
  /**
   * Names of the tools a profile's agents can call, read from the live
   * registry. The profile boots without its app, so nothing runs or serves.
   */
  listTools(name: string): Promise<string[]>;
  currentModel(name: string): Promise<ModelSelection>;
  listModels(name: string, provider?: string): Promise<ProviderModels[]>;
  /** Save the default model in a profile; `listed` is false when the provider does not list the model. */
  useModel(name: string, selection: ModelSelection): Promise<{ listed: boolean }>;
  /** Routable providers, and the routes Tack configured through the multi-provider adapter. */
  listRoutes(name: string): Promise<{ routable: { id: string; name: string }[]; configured: Record<string, ProviderRoute> }>;
  addRoute(name: string, id: string, route: ProviderRoute): Promise<void>;
  removeRoute(name: string, id: string): Promise<boolean>;
  /** Store a credential in Tack's shared credential file. */
  setCredential(ref: string, value: string): Promise<void>;
  credentialStatus(refs: readonly string[]): Promise<CredentialStatus[]>;
  /** The profile's default model and whether its provider key is configured (one boot). */
  readiness(name: string): Promise<Readiness>;
  /** The subagent provider rows the composed profile mounts, with their configs. */
  subagentRows(name: string): SubagentRow[];
  /** One short request through the profile's LLM router. */
  probeModel(name: string, selection: ModelSelection, prompt: string, timeoutMs: number): Promise<{ ok: boolean; answer?: string; error?: string }>;
}

/**
 * Point the runtime's home at the Tack home. Must run before any runtime
 * module is imported. TACK_HOME always wins: a pre-existing runtime home holds
 * profiles whose names collide with Tack's own compositions.
 */
export function bindHome(
  tackHome: string,
  env: NodeJS.ProcessEnv = process.env,
  warn: (line: string) => void = (line) => process.stderr.write(`${line}\n`),
): void {
  const existing = env[RUNTIME_HOME_ENV];
  if (existing !== undefined && existing !== "" && existing !== tackHome) {
    warn(`tack: ignoring ${RUNTIME_HOME_ENV}=${existing}; Tack uses ${tackHome} (set TACK_HOME to change it)`);
  }
  env[RUNTIME_HOME_ENV] = tackHome;
  // Plugins and the processes they start read this one: they must not resolve it again from another directory.
  env.TACK_HOME = tackHome;
}

/** Load the runtime. Imports the runtime lazily so {@link bindHome} takes effect first. */
export async function loadRuntime(tackHome: string): Promise<Runtime> {
  const [appBoot, homePaths, pluginOps, atomicWrite, cmdline, httpProxy, launchEnvironment] = await Promise.all([
    import("@deepseek-ai/dsh-app-boot"),
    import("@deepseek-ai/dsh-home-paths"),
    import("@deepseek-ai/dsh-plugin-manager/operations"),
    import("@deepseek-ai/dsh-atomic-write"),
    import("@deepseek-ai/dsh-cmdline"),
    import("@deepseek-ai/dsh-http-proxy"),
    import("@deepseek-ai/dsh-launch-environment"),
  ]);
  const credentials = await import("@deepseek-ai/dsh-credentials");
  const bootModules = { appBoot, cmdline, httpProxy, launchEnvironment };
  const pnpm = bundledPnpm();
  const boundHome = homePaths.resolveDshHome();
  if (resolve(boundHome) !== resolve(tackHome)) {
    throw new Error(`tack: runtime home is ${boundHome} but Tack home is ${tackHome}; bindHome() must run before the runtime loads`);
  }

  const profilesRoot = join(tackHome, PROFILES_DIR);
  const profileDir = (name: string): string => join(profilesRoot, name);

  const toInfo = (name: string, profile: ReturnType<typeof appBoot.loadProfileDirectory>): ProfileInfo => {
    const manifest = appBoot.readProfileManifest(BIN_NAME, profile.dir);
    const broken = brokenTemplate(name, PROFILE_TEMPLATES[name] ?? [], profile.skippedBundles);
    return {
      name,
      dir: profile.dir,
      ...(broken !== undefined && { broken }),
      bundles: [...(manifest.dsh?.profile?.bundles ?? [])],
      layers: profile.layers.map((layer) => layer.packageName),
      skipped: profile.skippedBundles.map(({ packageName, reason }) => ({ packageName, reason })),
    };
  };

  const load = (name: string) => {
    const dir = profileDir(name);
    if (!existsSync(join(dir, "package.json"))) {
      const template = PROFILE_TEMPLATES[name];
      if (template === undefined) {
        throw new Error(`tack: unknown profile "${name}": no template of that name and ${dir} does not exist`);
      }
      mkdirSync(dir, { recursive: true });
      appBoot.initProfile(dir, template);
    } else {
      const manifest = appBoot.readProfileManifest(BIN_NAME, dir);
      const next = reconcileTemplateBundles(manifest.dsh?.profile?.bundles ?? [], PROFILE_TEMPLATES[name] ?? []);
      if (next !== undefined) appBoot.writeProfileBundles(dir, manifest, next);
    }
    const root = join(dir, PROFILE_ROOT_FILENAME);
    if (!existsSync(root)) writeFileSync(root, PROFILE_ROOT_CONFIG);
    return appBoot.loadProfileDirectory(BIN_NAME, dir, INSTALL_ANCHOR);
  };

  /** The composition of a profile, in the order a boot applies it: its bundles, its own patch, the home's patch. */
  const layersOf = (name: string, profile: ReturnType<typeof appBoot.loadProfileDirectory>) => [
    ...profile.layers.map((layer) => ({ label: layer.packageName, patches: layer.patches })),
    { label: `${name}/${appBoot.PROFILE_PATCH_FILENAME}`, patches: profile.patches },
    { label: `~/${appBoot.PROFILE_PATCH_FILENAME}`, patches: appBoot.loadOptionalPatches(BIN_NAME, join(tackHome, appBoot.PROFILE_PATCH_FILENAME)) ?? [] },
  ];
  const compose = (name: string) => appBoot.composeEntries(layersOf(name, load(name)).map((layer) => layer.patches));

  const start = (name: string, profile: ReturnType<typeof appBoot.loadProfileDirectory>, patchFiles: readonly string[], args: readonly string[]) => {
    const broken = brokenTemplate(name, PROFILE_TEMPLATES[name] ?? [], profile.skippedBundles);
    if (broken !== undefined) throw new ProfileError(broken);
    appBoot.reportSkippedBundles(BIN_NAME, profile);
    return bootProfile(bootModules, {
      binName: BIN_NAME,
      name,
      profile,
      installAnchor: INSTALL_ANCHOR,
      home: tackHome,
      patchFiles,
      args,
      packageManager: pnpm.invocation,
      rootFilename: PROFILE_ROOT_FILENAME,
      rootConfig: PROFILE_ROOT_CONFIG,
    });
  };

  /** `use` with a one-boot patch file. Boot reads it before it mounts anything, so it is gone when `use` settles. */
  const withPatchFile = async <T>(text: string, use: (file: string) => Promise<T>): Promise<T> => {
    const dir = mkdtempSync(join(tmpdir(), "tack-patch-"));
    try {
      const file = join(dir, "run.patch.yml");
      writeFileSync(file, text);
      return await use(file);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  };

  /**
   * Boot the host services with the app rows (`HOST_PLANE`) and live reload disabled:
   * for settings, for the readiness `tack doctor` reports, or to list the tools.
   * The full bundle stack stays, so settings writes reconcile against the
   * same files a normal boot sees.
   */
  const withHostPlane = async <T>(name: string, use: (ctx: { get(service: string): unknown }) => Promise<T> | T, purpose: "settings" | "readiness" | "tools" = "settings"): Promise<T> => {
    const loaded = load(name);
    const ids = new Set<string>(["hmr"]);
    for (const layer of loaded.layers) {
      const plane = HOST_PLANE[layer.packageName] ?? "host";
      const off = plane === "app" || (plane === "tools" && purpose !== "tools");
      for (const patch of layer.patches as { insert?: { id?: string; name?: string }[] }[]) {
        for (const entry of patch.insert ?? []) {
          if (typeof entry.id !== "string") continue;
          // A plugin's agent presets wait on the preset service, which only an app mounts.
          const keep =
            (purpose !== "settings" && entry.id === INSPECTED_APP_ROW) ||
            (purpose === "tools" && TOOL_APP_ROWS.has(entry.id));
          if (entry.name === AGENT_PRESET_MODULE || (off && !keep)) ids.add(entry.id);
        }
      }
    }
    const rows = [...ids].map((id) => `- id: ${JSON.stringify(id)}\n  disabled: true\n`).join("");
    const { ctx, dispose } = await withPatchFile(rows, (file) => start(name, loaded, [file], []));
    try {
      if (purpose !== "settings" && loaded.layers.some((layer) => [TACK_BUNDLE_RESEARCH, TACK_BUNDLE_RESEARCH_RUN].includes(layer.packageName))) {
        const registry = ctx.get("tools") as { schemas(): { name: string }[] } | undefined;
        const names = new Set(registry?.schemas().map((tool) => tool.name));
        const missing = ["molplot_chart", "molplot_serve"].filter((tool) => !names.has(tool));
        if (missing.length > 0) throw new Error(`research capabilities did not activate: ${missing.join(", ")}`);
      }
      return await use(ctx as unknown as { get(service: string): unknown });
    } finally {
      await closeHostPlane(dispose, (line) => void process.stderr.write(`${line}\n`));
    }
  };

  const credentialsService = (ctx: models.ServiceGetter) => {
    const credentials = ctx.get("credentials") as
      | {
          set(ref: unknown, value: string): Promise<void>;
          describe(ref: unknown): Promise<{ configured: boolean; source?: string }>;
        }
      | undefined;
    if (credentials === undefined) throw new Error("tack: the credential store is not available");
    return credentials;
  };

  const pluginLocation = (dir: string) => ({ binName: BIN_NAME, profileDir: dir, installAnchor: INSTALL_ANCHOR });
  const LOCK_WAIT_MS = 120_000;

  return {
    name: "DSH",
    version: appBoot.getDshRuntimeVersion(),
    home: tackHome,
    packageManager: { name: "pnpm", version: pnpm.version },
    profileDir,
    ensureProfile: (name) => toInfo(name, load(name)),
    listProfiles: () => {
      if (!existsSync(profilesRoot)) return [];
      return readdirSync(profilesRoot, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && existsSync(join(profilesRoot, entry.name, "package.json")))
        .map((entry) => entry.name)
        .sort()
        .map((name) => {
          try {
            return toInfo(name, load(name));
          } catch (error) {
            return { name, dir: profileDir(name), bundles: [], layers: [], skipped: [{ packageName: "*", reason: String(error) }] };
          }
        });
    },
    composeRowIds: (name) => compose(name).map((entry) => entry.id),
    renderDump: (name, patchFiles) => {
      const profile = load(name);
      const layers = [
        ...layersOf(name, profile),
        ...patchFiles.map((file) => ({ label: file, patches: appBoot.loadOverlayPatches(BIN_NAME, resolve(file)) })),
      ];
      appBoot.reportSkippedBundles(BIN_NAME, profile);
      return appBoot.renderConfigDump(BIN_NAME, join(profile.dir, PROFILE_ROOT_FILENAME), layers);
    },
    boot: async (name, options) => {
      const { model, patchFiles, args } = options;
      if (model === undefined) return void (await start(name, load(name), patchFiles, args));
      // The model of this one run; the saved profile layer is untouched.
      const row = `- id: agent-default-model\n  config: ${JSON.stringify({ provider: model.provider, model: model.model })}\n`;
      await withPatchFile(row, (file) => start(name, load(name), [...patchFiles, file], args));
    },
    isStartupError: (error): error is Error => error instanceof appBoot.StartupError || error instanceof ProfileError,
    pluginCommand: async (name, verb, specs) => {
      const profile = load(name);
      const result = await pluginOps.runPluginCommand(
        { profile: name, dir: profile.dir, installAnchor: INSTALL_ANCHOR, cwd: process.cwd(), home: tackHome },
        [verb, ...specs],
        {
          ...pnpm.invocation,
          execution: "cli",
          outputBytes: 16_384,
          lockWaitMs: LOCK_WAIT_MS,
          lookupTimeoutMs: LOCK_WAIT_MS,
          onOutput: (text, stream) => void process[stream].write(text),
        },
      );
      return {
        exitCode: result.exitCode,
        incompatible: (result.incompatible ?? []).map(({ name: pkg, version }) => ({ name: pkg, version })),
        ...(result.exitCode !== 0 && { logPath: result.logPath }),
      };
    },
    listPlugins: (name) => {
      const profile = load(name);
      return appBoot.readProfilePlugins(pluginLocation(profile.dir)).dependencies.map((dependency) => {
        const tackCompat = readTackCompat(profile.dir, dependency.name);
        return {
          name: dependency.name,
          version: dependency.version,
          bundle: dependency.bundle,
          enabled: dependency.enabled,
          ...(tackCompat !== undefined && { tackCompat }),
        };
      });
    },
    setPluginEnabled: async (name, pluginName, enabled) => {
      const profile = load(name);
      const template = PROFILE_TEMPLATES[name] ?? [];
      if (!enabled && template.includes(pluginName)) {
        throw new Error(`tack: ${pluginName} is part of the "${name}" profile template and cannot be disabled`);
      }
      await atomicWrite.withFileLock(
        join(profile.dir, "package.json"),
        async () => {
          const inventory = appBoot.readProfilePlugins(pluginLocation(profile.dir));
          const plugin = inventory.dependencies.find((dependency) => dependency.name === pluginName);
          if (plugin === undefined) throw new Error(`tack: ${pluginName} is not installed in profile "${name}"`);
          if (!plugin.bundle) throw new Error(`tack: ${pluginName} is not a bundle; there is nothing to enable or disable`);
          const bundles = [...(inventory.manifest.dsh?.profile?.bundles ?? [])];
          const next = enabled
            ? bundles.includes(pluginName) ? bundles : [...bundles, pluginName]
            : bundles.filter((bundle) => bundle !== pluginName);
          appBoot.writeProfileBundles(profile.dir, inventory.manifest, next);
        },
        { waitMs: LOCK_WAIT_MS },
      );
    },
    currentModel: (name) => withHostPlane(name, (ctx) => models.currentSelection(ctx)),
    listModels: (name, provider) => withHostPlane(name, (ctx) => models.listProviderModels(ctx, provider)),
    useModel: (name, selection) => withHostPlane(name, (ctx) => models.saveSelection(ctx, selection)),
    listRoutes: (name) =>
      withHostPlane(name, (ctx) => {
        const llm = ctx.get("llm") as { listProviders(): { id: string; name: string }[] } | undefined;
        return { routable: llm?.listProviders() ?? [], configured: models.configuredRoutes(ctx) };
      }),
    addRoute: (name, id, route) => withHostPlane(name, (ctx) => models.setRoute(ctx, id, route)),
    removeRoute: (name, id) => withHostPlane(name, (ctx) => models.removeRoute(ctx, id)),
    setCredential: (ref, value) =>
      withHostPlane(CREDENTIAL_PROFILE, (ctx) => credentialsService(ctx).set(credentials.credentialRef(ref), value)),
    credentialStatus: (refs) =>
      withHostPlane(CREDENTIAL_PROFILE, async (ctx) => {
        const store = credentialsService(ctx);
        const result: CredentialStatus[] = [];
        for (const ref of refs) {
          const info = await store.describe(credentials.credentialRef(ref));
          result.push({ ref, configured: info.configured, ...(info.source !== undefined && { source: info.source }) });
        }
        return result;
      }),
    readiness: (name) =>
      withHostPlane(name, async (ctx) => {
        const selection = models.currentSelection(ctx);
        const model = `${selection.provider}/${selection.model}`;
        // The main harness's routes run on the engine's own login: `tack check` is the test.
        if (NATIVE_LOGIN_ROUTES.has(selection.provider)) return { model, keySet: true, keySource: `${selection.provider} login; verify with \`tack check\`` };
        const keyRef = models.configuredRoutes(ctx)[selection.provider]?.apiKeyEnv ?? DEFAULT_PROVIDER_KEYS[selection.provider];
        if (keyRef === undefined) return { model, keySet: false };
        const info = await credentialsService(ctx).describe(credentials.credentialRef(keyRef));
        return { model, keyRef, keySet: info.configured, ...(info.source !== undefined && { keySource: info.source }) };
      }, "readiness"),
    subagentRows: (name) => findSubagentRows(compose(name)),
    probeModel: (name, selection, prompt, timeoutMs) => withHostPlane(name, (ctx) => models.probeSelection(ctx, selection, prompt, timeoutMs)),
    listTools: (name) =>
      withHostPlane(name, (ctx) => {
        const tools = ctx.get("tools") as { schemas(): { name: string }[] } | undefined;
        if (tools === undefined) throw new Error(`tack: profile "${name}" mounts no tool registry`);
        return tools.schemas().map((schema) => schema.name).sort();
      }, "tools"),
  };
}
