/**
 * Persistent configuration for Spur's five agent roles: provider override,
 * reasoning effort, custom system prompt additions, and attached skills.
 * Kept in `$TACK_HOME/spur/roles.json` and read live by `SeriesEvents` on
 * every agent call.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { resolveTackHome } from "@tack/devkit";
import { readState, writeAtomic } from "@tack/lab";
import type { Effort } from "./core/effort.js";

export const ROLE_IDS = ["census", "chief", "lead", "worker", "reviewer"] as const;
export type RoleId = (typeof ROLE_IDS)[number];

export interface RoleConfig {
  id: RoleId;
  name: string;
  mode: "Read-only" | "Worktree";
  /** Empty string inherits the run's provider. */
  provider: string;
  effort: Effort;
  /** Additional role system instructions injected into the agent's prompt. */
  prompt: string;
  /** Skills this role should load when relevant. */
  skills: string[];
  /** Whether this role differs from its built-in defaults. */
  customized?: boolean;
}

export interface RolePatch {
  provider?: string;
  effort?: Effort;
  prompt?: string;
  skills?: string[];
  reset?: boolean;
}

export interface SkillOption {
  id: string;
  description: string;
}

export const DEFAULT_ROLES: Record<RoleId, Omit<RoleConfig, "customized">> = {
  census: {
    id: "census",
    name: "Census",
    mode: "Read-only",
    provider: "",
    effort: "medium",
    prompt: "",
    skills: [],
  },
  chief: {
    id: "chief",
    name: "Chief",
    mode: "Read-only",
    provider: "",
    effort: "high",
    prompt: "",
    skills: [],
  },
  lead: {
    id: "lead",
    name: "Area Lead",
    mode: "Read-only",
    provider: "",
    effort: "high",
    prompt: "",
    skills: [],
  },
  worker: {
    id: "worker",
    name: "Worker",
    mode: "Worktree",
    provider: "",
    effort: "medium",
    prompt: "",
    skills: [],
  },
  reviewer: {
    id: "reviewer",
    name: "Reviewer",
    mode: "Read-only",
    provider: "",
    effort: "high",
    prompt: "",
    skills: [],
  },
};

/** Maps a Spur workflow phase to one of the five canonical agent roles. */
export function roleForPhase(phase: string): RoleId | undefined {
  switch (phase) {
    case "Census":
      return "census";
    case "Chief":
      return "chief";
    case "Lead":
      return "lead";
    case "Implement":
    case "Deliver":
      return "worker";
    case "Review":
      return "reviewer";
    default:
      return undefined;
  }
}

export const rolesPath = (): string => join(resolveTackHome(process.env), "spur", "roles.json");

type StoredOverrides = Partial<Record<RoleId, Partial<Pick<RoleConfig, "provider" | "effort" | "prompt" | "skills">>>>;

const sanitizeSkills = (skills: readonly string[]): string[] =>
  [...new Set(skills.map((s) => s.trim()).filter(Boolean))];

function resolveRole(id: RoleId, override?: StoredOverrides[RoleId]): RoleConfig {
  const base = DEFAULT_ROLES[id];
  if (!override) return { ...base, skills: [...base.skills], customized: false };
  const provider = typeof override.provider === "string" ? override.provider.trim() : base.provider;
  const effort = override.effort ?? base.effort;
  const prompt = typeof override.prompt === "string" ? override.prompt : base.prompt;
  const skills = Array.isArray(override.skills) ? sanitizeSkills(override.skills) : [...base.skills];
  const customized =
    provider !== base.provider ||
    effort !== base.effort ||
    prompt !== base.prompt ||
    skills.length !== base.skills.length ||
    skills.some((s, i) => s !== base.skills[i]);
  return { ...base, provider, effort, prompt, skills, customized };
}

export interface RoleStore {
  list(): RoleConfig[];
  get(id: RoleId): RoleConfig;
  update(id: RoleId, patch: RolePatch): RoleConfig[];
}

export function createRoleStore(path?: string, warn: (message: string) => void = () => undefined): RoleStore {
  const overrides: StoredOverrides =
    (path &&
      readState<{ roles?: StoredOverrides }>(
        path,
        warn,
        (data) => typeof data === "object" && data !== null && typeof (data as { roles?: unknown }).roles === "object",
      )?.roles) ||
    {};

  const persist = () => {
    if (!path) return;
    writeAtomic(path, `${JSON.stringify({ version: 1, roles: overrides }, null, 2)}\n`);
  };

  return {
    list: () => ROLE_IDS.map((id) => resolveRole(id, overrides[id])),
    get: (id) => resolveRole(id, overrides[id]),
    update: (id, patch) => {
      if (patch.reset) {
        delete overrides[id];
      } else {
        const current = resolveRole(id, overrides[id]);
        overrides[id] = {
          provider: patch.provider !== undefined ? patch.provider.trim() : current.provider,
          effort: patch.effort ?? current.effort,
          prompt: patch.prompt !== undefined ? patch.prompt : current.prompt,
          skills: patch.skills !== undefined ? sanitizeSkills(patch.skills) : current.skills,
        };
      }
      persist();
      return ROLE_IDS.map((roleId) => resolveRole(roleId, overrides[roleId]));
    },
  };
}

/** Parse name/description from a SKILL.md YAML frontmatter block. */
function parseSkillMeta(file: string, fallbackId: string): SkillOption {
  try {
    const raw = readFileSync(file, "utf8").slice(0, 1200);
    const front = raw.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (!front) return { id: fallbackId, description: "" };
    const name = front[1]!.match(/^name:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || fallbackId;
    const desc = front[1]!.match(/^description:\s*(.+)$/m)?.[1]?.trim().replace(/^['"]|['"]$/g, "") || "";
    return { id: name, description: desc.length > 90 ? `${desc.slice(0, 89)}…` : desc };
  } catch {
    return { id: fallbackId, description: "" };
  }
}

/** Discover locally installed skills so the Agents panel can offer a picker. */
export function discoverSkills(extraDirs: readonly string[] = []): SkillOption[] {
  const home = homedir();
  const dirs = [...extraDirs, join(home, ".agents", "skills"), join(home, ".gemini", "config", "skills")];
  const seen = new Map<string, SkillOption>();
  for (const dir of dirs) {
    if (!existsSync(dir)) continue;
    try {
      for (const entry of readdirSync(dir, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        const skillFile = join(dir, entry.name, "SKILL.md");
        if (!existsSync(skillFile)) continue;
        const meta = parseSkillMeta(skillFile, entry.name);
        if (!seen.has(meta.id)) seen.set(meta.id, meta);
      }
    } catch {
      // Ignore unreadable skill directories.
    }
  }
  return [...seen.values()].toSorted((a, b) => a.id.localeCompare(b.id));
}
