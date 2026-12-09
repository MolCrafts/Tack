/**
 * The knowledge contract (§3.6): the only storage instruction a paper plugin
 * gives its agent. It names no storage backend (C1): with a research-record
 * skill the agent uses it; without one it writes the isomorphic file layout.
 * Plugins put {@link knowledgeContract} into their SKILL.md and persona.
 */
import { uuidv7 } from "./util.js";

export type ContractKind = "reproduce" | "taskforge";

/** The only frontmatter keys a knowledge document may use (C5). */
export const FRONTMATTER_KEYS = ["class", "name", "created_by", "created_at", "tags"] as const;

export const KNOWLEDGE_CLASSES = ["Literature", "Note", "Plan", "Report", "Finding", "Observation"] as const;
export type KnowledgeClass = (typeof KNOWLEDGE_CLASSES)[number];

const ROWS: Record<ContractKind, [string, string, string][]> = {
  reproduce: [
    ["The paper", "`Literature`", "— (state the PDF path and sha256 in the body)"],
    ["Blocks and the claim inventory", "registered files `paper/` and `claims.json`, plus a `Note` describing them", "`@source` the paper"],
    ["Reproduction spec", "`Plan`", "`@source` the paper; `@claims` claims.json"],
    ["Critic / judge / diagnosis analyses", "`Report`", "`@evaluates` what was judged; `@evidence` the evidence files"],
    ["Reproduction verdict", "`Finding`", "`@evidence` the Reports and the registered bundle"],
    ["Source issues in the paper, residual experience entries, environment problems", "`Observation`", "`@source` the paper block or the run record"],
    ["Reproduction bundle, gate evidence, logs, Compute Profiles and locks", "registered files", "—"],
  ],
  taskforge: [
    ["Source materials (papers, datasets)", "`Literature`", "— (state paths and sha256 in the body)"],
    ["Blocks and the claim inventory, when used", "registered files `paper/` and `claims.json`, plus a `Note` describing them", "`@source` the paper"],
    ["Design brief (QuestionDesignBrief.md / .json)", "`Plan`", "`@source` the materials; `@evidence` the inquiry journal"],
    ["Whole-package reviews, blind-result reviews, whole-question scientific review", "`Report`", "`@evaluates` the question package; `@evidence` the trace files"],
    ["Experience card (why a blind attempt scored above the threshold)", "`Finding`", "`@evidence` the blind result, submission and trace"],
    ["Freeze or publication decision", "`Finding`", "`@evidence` the Reports and the registered package"],
    ["Source issues in the materials, platform failures", "`Observation`", "`@source` the material location or the run record"],
    ["Task directory snapshots, question packages (each vN), inquiry journals, blind evidence, sealed submissions, Compute Profiles and locks", "registered files", "—"],
  ],
};

/**
 * The knowledge contract as markdown, for a plugin's SKILL.md and persona.
 * The text is fixed per kind and names no storage backend.
 */
export function knowledgeContract(kind: ContractKind): string {
  const rows = ROWS[kind].map(([content, klass, refs]) => `| ${content} | ${klass} | ${refs} |`).join("\n");
  return `## How to save your work

What you produce is of two kinds: **knowledge documents** and **registered files**.

1. If your environment provides a research-record tool (a skill), save through it: write each knowledge document with the class from the table below, register produced files as citable files, and link documents to each other with the references it returns. Do not imitate its directory layout by hand.
2. If there is no such tool, save under the working root:
   - Write a knowledge document as \`knowledges/<slug>.md\`, starting with YAML frontmatter that uses only the keys \`class\`, \`name\`, \`created_by\`, \`created_at\`, \`tags\`; put any other structured content in a \`\`\`json fenced block in the body.
   - Put a registered file under \`assets/<slug>/\`: the payload file or directory plus an \`asset.json\` of the form \`{"id","title","sha256","created_at","origin":{"kind":"produced|imported","by","from"}}\`, where \`id\` is a UUIDv7.
   - Write a reference between documents as \`[@<role> <label>](<target>)\` with a relative \`target\`.
3. Every Report, Finding and Observation must reference at least one registered file.
4. Never copy the paper PDF; reference its path and sha256.
5. An image is not a file: cite an image by its \`repo@sha256:<digest>\` and its lock file; never export the image itself.

| Content | Class | Must reference (role) |
|---|---|---|
${rows}
`;
}

export interface FrontmatterCheck {
  ok: boolean;
  /** Keys outside {@link FRONTMATTER_KEYS}. */
  extra: string[];
  missing: string[];
}

/** Check a knowledge document's frontmatter keys against C5 (top-level keys only). */
export function checkFrontmatter(markdown: string): FrontmatterCheck {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/u.exec(markdown);
  if (match === null) return { ok: false, extra: [], missing: [...FRONTMATTER_KEYS] };
  const keys = match[1]!
    .split(/\r?\n/u)
    .map((line) => /^([A-Za-z_][\w-]*)\s*:/u.exec(line)?.[1])
    .filter((key): key is string => key !== undefined);
  const extra = keys.filter((key) => !(FRONTMATTER_KEYS as readonly string[]).includes(key));
  const missing = (["class", "name"] as const).filter((key) => !keys.includes(key));
  return { ok: extra.length === 0 && missing.length === 0, extra, missing };
}

/** An `asset.json` record for the file-layout fallback. */
export function assetRecord(input: { title: string; sha256: string; kind: "produced" | "imported"; by: string; from?: string; now?: Date }) {
  const now = input.now ?? new Date();
  return {
    id: uuidv7(now.getTime()),
    title: input.title,
    sha256: input.sha256,
    created_at: now.toISOString(),
    origin: { kind: input.kind, by: input.by, ...(input.from !== undefined && { from: input.from }) },
  };
}
