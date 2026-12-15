/**
 * Judicious, the engineering discipline every development worker follows:
 * reuse before creating, put code where it belongs, and critique, distill,
 * consolidate, harden or polish with the project's own tests. The skills in
 * ../skills/judicious are a verbatim copy of Roy-Kid/judicious (MIT, see its
 * LICENSE) at 469de89; refresh them by copying that repository's `skills/`,
 * `AGENTS.md` and `LICENSE` over them.
 *
 * Workers run under Codex or Claude Code, through DSH or Tack's own drivers,
 * so the skills reach them the way Judicious's card prescribes for any
 * environment: the card goes into the prompt, and each skill is named with
 * the absolute path of its `SKILL.md` for the worker to read and follow.
 */
import { readdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

/** The vendored Judicious package (src/ and lib/ both sit one level below the package root). */
export const JUDICIOUS_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..", "skills", "judicious");

/** The card's rules: AGENTS.md without its title and its install-oriented "Skills" section. */
function card(): string {
  const text = readFileSync(join(JUDICIOUS_ROOT, "AGENTS.md"), "utf8");
  const end = text.indexOf("\n## Skills");
  if (!text.startsWith("# Judicious\n") || end < 0) throw new Error(`${join(JUDICIOUS_ROOT, "AGENTS.md")} is not Judicious's card (no title or no "## Skills" section)`);
  return text.slice("# Judicious\n".length, end).trim();
}

/**
 * What a development worker's prompt carries: the card, then every skill
 * with the path of its instructions. `use` says which skills this step
 * calls for (one sentence, the caller's own).
 */
export function judiciousGuidance(use: string): string {
  const skills = readdirSync(join(JUDICIOUS_ROOT, "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory())
    .map((entry) => entry.name)
    .sort();
  const list = skills.map((name) => `- ${name}: ${join(JUDICIOUS_ROOT, "skills", name, "SKILL.md")}`).join("\n");
  return `## Engineering discipline (Judicious)

${card()}

Its skills are files: when one applies, read its SKILL.md and follow it (read the other skills it names the same way).
${list}

${use}`;
}
