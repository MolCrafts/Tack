/**
 * A session's record directory is Harbor's agent logs directory: the harness's
 * native transcripts under `sessions/`, at the paths Harbor's own converters
 * read (`sessions/YYYY/MM/DD/rollout-*.jsonl` for Codex,
 * `sessions/projects/<cwd-slug>/<id>.jsonl` for Claude Code). Transcripts are
 * copied from where the CLI keeps them, never rewritten.
 */
import { closeSync, cpSync, existsSync, mkdirSync, openSync, readdirSync, readSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";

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

function walk(dir: string, out: string[]): void {
  if (!existsSync(dir)) return;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) walk(path, out);
    else out.push(path);
  }
}

/** The parent thread a rollout names in its first line (`session_meta`), if it is a subagent's. */
function rolloutParent(file: string): string | undefined {
  const fd = openSync(file, "r");
  try {
    const buffer = Buffer.alloc(256 * 1024);
    const text = buffer.subarray(0, readSync(fd, buffer, 0, buffer.length, 0)).toString("utf8");
    const line = text.split("\n", 1)[0] ?? "";
    const match = /"parent_thread_id":"([^"]+)"/.exec(line);
    return match?.[1];
  } finally {
    closeSync(fd);
  }
}

const ROLLOUT_NAME = /^rollout-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-(.+)\.jsonl$/;

/**
 * Copy the rollouts of `threadIds`, and of every subagent thread descended
 * from them, from Codex's session store into `<record>/sessions`; returns the
 * copied paths. Descendants are found from each rollout's own `session_meta`
 * (`parent_thread_id`), so subagents spawned before a resume are kept too.
 */
export function copyCodexRollouts(home: string, threadIds: Iterable<string>, record: string): string[] {
  const ids = new Set(threadIds);
  const sessions = join(home, "sessions");
  const files: string[] = [];
  walk(sessions, files);
  const rollouts = new Map<string, string>();
  for (const file of files) {
    const match = ROLLOUT_NAME.exec(file.split("/").pop() ?? "");
    if (match !== null) rollouts.set(file, match[1]!);
  }
  const parents = new Map<string, string | undefined>();
  for (let grew = true; grew; ) {
    grew = false;
    for (const [file, id] of rollouts) {
      if (ids.has(id)) continue;
      if (!parents.has(file)) parents.set(file, rolloutParent(file));
      const parent = parents.get(file);
      if (parent !== undefined && ids.has(parent)) {
        ids.add(id);
        grew = true;
      }
    }
  }
  const copied: string[] = [];
  for (const [file, id] of rollouts) {
    if (!ids.has(id)) continue;
    const target = join(record, "sessions", relative(sessions, file));
    mkdirSync(dirname(target), { recursive: true });
    cpSync(file, target);
    copied.push(target);
  }
  return copied;
}

/** Copy one Claude Code session (with its subagent transcripts) into `<record>/sessions/projects/<slug>/`. */
export function copyClaudeSession(configDir: string, cwd: string, sessionId: string, record: string): string[] {
  const slug = claudeProjectSlug(cwd);
  const source = join(configDir, "projects", slug);
  const target = join(record, "sessions", "projects", slug);
  const copied: string[] = [];
  const transcript = join(source, `${sessionId}.jsonl`);
  if (existsSync(transcript)) {
    mkdirSync(target, { recursive: true });
    cpSync(transcript, join(target, `${sessionId}.jsonl`));
    copied.push(join(target, `${sessionId}.jsonl`));
  }
  const children = join(source, sessionId);
  if (existsSync(children) && statSync(children).isDirectory()) {
    cpSync(children, join(target, sessionId), { recursive: true });
    copied.push(join(target, sessionId));
  }
  return copied;
}

/** The session's own facts beside its transcripts. */
export function writeSessionInfo(record: string, info: Record<string, unknown>): void {
  mkdirSync(record, { recursive: true });
  writeFileSync(join(record, "session.json"), `${JSON.stringify(info, null, 2)}\n`);
}
