import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

export const REPO_ROOT = resolve(import.meta.dirname, "..");
const BIN = join(REPO_ROOT, "packages", "tack", "lib", "bin.js");

export function readJson<T>(path: string): T {
  return JSON.parse(readFileSync(path, "utf8")) as T;
}

export function tempHome(): string {
  return mkdtempSync(join(tmpdir(), "tack-test-home-"));
}

/** Environment for a spawned Tack: isolated home, no credentials, telemetry off. */
function testEnv(home: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, TACK_HOME: home, DSH_TELEMETRY_DISABLED: "1" };
  delete env.DEEPSEEK_API_KEY;
  delete env.DSH_HOME;
  return env;
}

interface SpawnResult {
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Run the repository's built `tack` in an isolated home (and, for a test that looks at them, with its own temporary files). */
export function spawnTack(args: readonly string[], options: { home: string; tmp?: string }): Promise<SpawnResult> {
  return new Promise((resolvePromise, reject) => {
    const child = spawn(process.execPath, [BIN, ...args], {
      env: { ...testEnv(options.home), ...(options.tmp !== undefined && { TMPDIR: options.tmp }) },
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString()));
    child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString()));
    child.on("error", reject);
    child.on("close", (code) => resolvePromise({ code, stdout, stderr }));
  });
}

export interface DumpRow {
  id: string;
  name?: string;
  disabled?: string;
  lines: string[];
}

/** Top-level rows of a `tack doctor --dump-config` document (id, module name, disabled expression). */
export function parseDumpRows(text: string): DumpRow[] {
  const rows: DumpRow[] = [];
  let current: DumpRow | undefined;
  for (const line of text.split("\n")) {
    const id = /^- id: (.+)$/.exec(line);
    if (id) {
      current = { id: id[1]!.replace(/^['"]|['"]$/g, ""), lines: [] };
      rows.push(current);
      continue;
    }
    if (current === undefined) continue;
    if (!line.startsWith("  ")) {
      if (line.trim() !== "" && !line.startsWith("#")) current = undefined;
      continue;
    }
    current.lines.push(line);
    const name = /^ {2}name: (.+)$/.exec(line);
    if (name) current.name = name[1]!.replace(/^['"]|['"]$/g, "");
    const disabled = /^ {2}disabled: (.+)$/.exec(line);
    if (disabled) current.disabled = disabled[1]!;
  }
  return rows;
}
