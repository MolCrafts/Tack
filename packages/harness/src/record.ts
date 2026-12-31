/**
 * A session's record directory is Harbor's agent logs directory: the harness's
 * native transcripts under `sessions/`, at the paths Harbor's own converters
 * read (`sessions/YYYY/MM/DD/rollout-*.jsonl` for Codex,
 * `sessions/projects/<cwd-slug>/<id>.jsonl` for Claude Code). Transcripts are
 * copied from where the CLI keeps them, never rewritten.
 */
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { cp, mkdir, open, readdir } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, dirname, join, relative } from "node:path";

export function codexHome(env: Record<string, string | undefined> = process.env): string {
  return env.CODEX_HOME ?? join(homedir(), ".codex");
}

export function claudeConfigDir(env: Record<string, string | undefined> = process.env): string {
  return env.CLAUDE_CONFIG_DIR ?? join(homedir(), ".claude");
}

/** Claude Code's project directory name for a working directory. */
export function claudeProjectSlug(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9-]/g, "-");
}

const missing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === "ENOENT";

/** The files under `dir`; none when it does not exist. */
async function filesUnder(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true, recursive: true }).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  return entries.filter((entry) => !entry.isDirectory()).map((entry) => join(entry.parentPath, entry.name));
}

/** Each rollout's parent thread, read once: its first line never changes, and the store only grows. */
const parents = new Map<string, string | undefined>();

/** The parent thread a rollout names in its first line (`session_meta`), if it is a subagent's. */
async function rolloutParent(file: string): Promise<string | undefined> {
  if (parents.has(file)) return parents.get(file);
  const handle = await open(file, "r").catch((error: unknown) => {
    if (missing(error)) return undefined; // Codex moved or deleted it since the listing
    throw error;
  });
  if (handle === undefined) return undefined;
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    const line = buffer.toString("utf8", 0, bytesRead).split("\n", 1)[0] ?? "";
    const parent = /"parent_thread_id":"([^"]+)"/.exec(line)?.[1];
    // An empty file is a rollout Codex has just created.
    if (line !== "") parents.set(file, parent);
    return parent;
  } finally {
    await handle.close();
  }
}

const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

/**
 * Copy the rollouts of `threadIds`, and of every subagent thread descended
 * from them, from Codex's session store into `<record>/sessions`; returns the
 * copied paths. Descendants are found from each rollout's own `session_meta`
 * (`parent_thread_id`), so subagents spawned before a resume are kept too.
 */
export async function copyCodexRollouts(home: string, threadIds: Iterable<string>, record: string): Promise<string[]> {
  const ids = new Set(threadIds);
  const sessions = join(home, "sessions");
  const rollouts: { file: string; id: string; parent?: string }[] = [];
  for (const file of await filesUnder(sessions)) {
    const id = ROLLOUT_NAME.exec(basename(file))?.[1];
    if (id !== undefined) rollouts.push({ file, id, ...(!ids.has(id) && { parent: await rolloutParent(file) }) });
  }
  for (let grew = true; grew; ) {
    grew = false;
    for (const { id, parent } of rollouts) {
      if (ids.has(id) || parent === undefined || !ids.has(parent)) continue;
      ids.add(id);
      grew = true;
    }
  }
  const copied: string[] = [];
  for (const { file, id } of rollouts) {
    if (!ids.has(id)) continue;
    const target = join(record, "sessions", relative(sessions, file));
    await mkdir(dirname(target), { recursive: true });
    await cp(file, target);
    copied.push(target);
  }
  return copied;
}

/** Copy one Claude Code session (with its subagent transcripts) into `<record>/sessions/projects/<slug>/`. */
export async function copyClaudeSession(configDir: string, cwd: string, sessionId: string, record: string): Promise<string[]> {
  const slug = claudeProjectSlug(cwd);
  const copied: string[] = [];
  // The transcript, and the directory of its subagents' transcripts; either may be absent.
  for (const name of [`${sessionId}.jsonl`, sessionId]) {
    const target = join(record, "sessions", "projects", slug, name);
    try {
      await cp(join(configDir, "projects", slug, name), target, { recursive: true });
      copied.push(target);
    } catch (error) {
      if (!missing(error)) throw error;
    }
  }
  return copied;
}

/** Whether Claude Code still has a conversation. It keeps one per project directory, and resumes it from any other. */
export async function hasClaudeSession(configDir: string, sessionId: string): Promise<boolean> {
  const projects = join(configDir, "projects");
  const names = await readdir(projects).catch((error: unknown) => {
    if (missing(error)) return [];
    throw error;
  });
  return names.some((name) => existsSync(join(projects, name, `${sessionId}.jsonl`)));
}

/** The session's own facts beside its transcripts. */
export function writeSessionInfo(record: string, info: Record<string, unknown>): void {
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "session.json"), `${JSON.stringify(info, null, 2)}\n`);
}
