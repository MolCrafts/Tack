import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot, sourcePath } from "../discovery/source.js";
import { command, readRemote } from "./process.js";
import type { Deployment } from "./config.js";

export interface Edit {
  path: string;
  before: string;
  after: string;
}
export interface Patch {
  title: string;
  mechanism: string;
  risks: string;
  edits: Edit[];
}

export function editable(path: string, allow: string[]): boolean {
  return (
    sourcePath(path) &&
    !/^(?:AGENTS|CMakeLists|WORKFLOW)\b/i.test(path) &&
    !/(^|\/)(?:CMakeLists\.txt|AGENTS\.md|setup\.py|conftest\.py)$/i.test(path) &&
    allow.some((entry) => (entry.endsWith("/") ? path.startsWith(entry) : path === entry))
  );
}

export function applyEdits(original: string | undefined, edits: Edit[]): string {
  let text = original ?? "";
  for (const { before, after } of edits) {
    if (
      typeof before !== "string" ||
      typeof after !== "string" ||
      (!before && (original !== undefined || text)) ||
      before === after ||
      before.includes("\0") ||
      after.includes("\0")
    )
      throw new Error("Invalid replacement");
    const offset = text.indexOf(before);
    if (offset < 0 || (before && text.indexOf(before, offset + 1) >= 0))
      throw new Error("The source anchor must match exactly once");
    text = text.slice(0, offset) + after + text.slice(offset + before.length);
  }
  if (!text.trim() || original === text) throw new Error("Empty change");
  return text;
}

/** Git plumbing gives each proposal its own index, parent and immutable tree.
 * No checkout, staging, cleanup or rollback operation touches the user's files. */
export class Repository {
  constructor(
    readonly config: Deployment,
    readonly signal: AbortSignal,
  ) {}

  git(args: string[], input?: string, env: NodeJS.ProcessEnv = {}) {
    return command("git", args, {
      cwd: this.config.checkout,
      signal: this.signal,
      input,
      env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_NO_REPLACE_OBJECTS: "1", ...env },
    });
  }

  async pin(publish: boolean) {
    const base = snapshot(this.config.checkout);
    if (publish) {
      const urls = [
        await this.git(["remote", "get-url", "--push", "--all", "origin"]),
        await this.git(["remote", "get-url", "origin"]),
      ];
      for (const url of urls) {
        const match =
          /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([\w.-]+\/[\w.-]+)$/i.exec(
            url.trim(),
          );
        if (!match || match[1]!.replace(/\.git$/i, "").toLowerCase() !== this.config.target.toLowerCase())
          throw new Error("Unexpected GitHub remote");
      }
      await this.checkBranch(base.sha);
    }
    return base;
  }

  async checkBranch(sha: string) {
    const remote = await readRemote(
      () => this.git(["ls-remote", "--exit-code", "origin", "refs/heads/" + this.config.branch]),
      this.signal,
    );
    if (remote.split(/\s/)[0] !== sha)
      throw new Error("Target branch moved. Discover and measure on its current head.");
  }

  diff(base: string, head: string) {
    return this.git(["diff", "--no-ext-diff", "--no-textconv", "--no-renames", base, head, "--"]);
  }

  async propose(parent: string, patch: Patch, existing?: string): Promise<string> {
    if (
      !patch?.title?.trim() ||
      !patch.mechanism?.trim() ||
      !patch.risks?.trim() ||
      !Array.isArray(patch.edits) ||
      !patch.edits.length ||
      patch.edits.length > 32 ||
      JSON.stringify(patch).length > 128000
    )
      throw new Error("No bounded, explained patch");
    const src = snapshot(this.config.checkout, parent);
    const dir = mkdtempSync(join(tmpdir(), "tack-index-"));
    const env = { GIT_INDEX_FILE: join(dir, "index") };
    try {
      await this.git(["read-tree", parent], undefined, env);
      for (const path of new Set(patch.edits.map((x) => x.path))) {
        if (!editable(path, this.config.editable)) throw new Error("Outside the approved source scope: " + path);
        const entry = (await this.git(["ls-tree", parent, "--", path])).trim();
        if (entry && !entry.startsWith("100644 blob ")) throw new Error("Only regular source files can change");
        const edits = patch.edits.filter((e) => e.path === path);
        const content = applyEdits(entry ? src.read(path) : undefined, edits);
        // Preserve test inputs and assertions. The evaluator also runs the original tests.
        if (/^tests?\//.test(path) && edits.some((e) => !e.after.includes(e.before)))
          throw new Error("Tests may only be extended");
        const oid = (await this.git(["hash-object", "-w", "--stdin"], content, env)).trim();
        await this.git(["update-index", "--add", "--cacheinfo", "100644", oid, path], undefined, env);
      }
      const tree = (await this.git(["write-tree"], undefined, env)).trim();
      await this.git(["diff", "--cached", "--no-ext-diff", "--check", parent], undefined, env);
      if (existing) {
        if (
          !/^[a-f0-9]{40}$/.test(existing) ||
          (await this.git(["show", "-s", "--format=%T %P", existing])).trim() !== tree + " " + parent
        ) {
          throw new Error("Saved commit does not match the approved edits and parent");
        }
        return existing;
      }
      const message = patch.title.replace(/\s+/g, " ").trim().slice(0, 110) + "\n\n" + patch.mechanism.trim() + "\n";
      const sha = (await this.git(["commit-tree", tree, "-p", parent], message, env)).trim();
      const diff = await this.diff(parent, sha);
      if (!diff.trim() || diff.length > 96000) throw new Error("Empty or oversized diff");
      return sha;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
}
