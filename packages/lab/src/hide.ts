import { appendFileSync, existsSync, mkdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Keep the records out of `git status` when the workspace is itself a checkout (local exclude, never committed). */
export function hideRecords(root: string): void {
  const git = join(root, ".git");
  try {
    if (!statSync(git).isDirectory()) return;
  } catch {
    return;
  }
  const path = join(git, "info", "exclude");
  const text = existsSync(path) ? readFileSync(path, "utf8") : "";
  const missing = ["/index.md", "/projects/"].filter((line) => !text.split("\n").includes(line));
  if (missing.length === 0) return;
  mkdirSync(join(git, "info"), { recursive: true });
  appendFileSync(path, `${text === "" || text.endsWith("\n") ? "" : "\n"}# Tack records (molab workspace format)\n${missing.join("\n")}\n`);
}
