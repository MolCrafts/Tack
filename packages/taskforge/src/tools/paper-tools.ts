/** `paper_ingest` and `paper_claims` (§3.1, §3.2) as tools, over paper-core. */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type ClaimsDoc, paperClaims, paperIngest } from "@molcrafts/paper-core";
import { json, type ToolSpec } from "./types.js";

export function paperIngestTool(): ToolSpec<{ pdf: string; out_dir: string; supplement_pdf?: string }> {
  return {
    name: "paper_ingest",
    description:
      "Split a paper PDF into stable blocks: writes <out_dir>/paper.json and blocks.jsonl (ids p<page>.<n> for the main text, s<page>.<n> for supplementary material). The PDF is not copied. Re-ingesting the same PDF keeps the same ids.",
    parameters: {
      pdf: { type: "string", required: true, description: "Path of the paper PDF." },
      out_dir: { type: "string", required: true, description: "Directory to write, conventionally <work>/paper." },
      supplement_pdf: { type: "string", description: "Optional separate supplementary-material PDF." },
    },
    async execute(args) {
      const result = paperIngest(resolve(args.pdf), resolve(args.out_dir), args.supplement_pdf !== undefined ? { supplementPdf: resolve(args.supplement_pdf) } : {});
      const kinds: Record<string, number> = {};
      for (const block of result.blocks) kinds[block.kind] = (kinds[block.kind] ?? 0) + 1;
      return {
        text: `${result.unchanged ? "Already ingested (ids unchanged)" : "Ingested"}: ${result.blocks.length} blocks from ${result.paper.pages} pages with ${result.paper.extractor} into ${result.dir}.\n${json({ paper: result.paper, kinds })}`,
        meta: { paper: result.paper, blocks: result.blocks.length },
      };
    },
  };
}

export function paperClaimsTool(): ToolSpec<{ paper_dir: string; draft_path: string; published_path?: string; out?: string }> {
  return {
    name: "paper_claims",
    description:
      "Validate a drafted claim inventory against the ingested paper and write claims.json when it is valid. Every claim needs at least one anchor whose quote occurs in its block; depends_on must be acyclic; software versions are recorded exactly as the paper states them, each with an anchor, or null with a null anchor when the paper gives none. Returns every problem when the draft is invalid.",
    parameters: {
      paper_dir: { type: "string", required: true, description: "The paper/ directory written by paper_ingest." },
      draft_path: { type: "string", required: true, description: "A JSON file holding the drafted {paper_sha256, claims: [...]}." },
      published_path: { type: "string", description: "A previously published claims.json whose ids must keep their statements." },
      out: { type: "string", description: "Where to write claims.json (default: next to paper_dir)." },
    },
    async execute(args) {
      const draft = JSON.parse(readFileSync(resolve(args.draft_path), "utf8")) as unknown;
      const published = args.published_path !== undefined && existsSync(resolve(args.published_path)) ? (JSON.parse(readFileSync(resolve(args.published_path), "utf8")) as ClaimsDoc) : undefined;
      const result = paperClaims(resolve(args.paper_dir), draft, { ...(published !== undefined && { published }), ...(args.out !== undefined && { out: resolve(args.out) }) });
      return result.ok
        ? { text: `claims.json written to ${result.path}.`, meta: { path: result.path } }
        : { text: `The draft is not valid; nothing was written.\n${json(result.problems)}`, meta: { problems: result.problems } };
    },
  };
}
