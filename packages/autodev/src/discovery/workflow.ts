import { codebase, readGap, type GapSource } from "./gaps.js";
import type { Pipeline } from "../core/pipeline.js";
import type { Steps } from "../core/engine.js";
import type { Snapshot } from "./source.js";
import { withList, type Research } from "../strategies/patch.js";

/** Both strategies consume the same verified gap and research. */
export async function discovery(
  steps: Steps,
  src: Snapshot,
  goal: string,
  pipeline: Pipeline,
  workloads: Record<string, string>,
  source: GapSource = codebase,
) {
  steps.phase("Discovery");
  const ids = Object.keys(workloads);
  const spec = source.discover(goal, pipeline, ids);
  const overview = src.overview();
  const gap = readGap(
    await steps.decide({ ...spec, prompt: [spec.prompt, JSON.stringify(workloads), overview].join("\n") }),
    ids,
  );
  if (
    gap.quote.trim().length < 8 ||
    !src.files.includes(gap.source) ||
    !src.read(gap.source).includes(gap.quote) ||
    !overview.includes("\n--- " + gap.source + "\n") ||
    !overview.includes(gap.quote) ||
    /\.(md|txt)$/i.test(gap.source)
  ) {
    throw new Error("Discovery did not cite a line in the pinned source");
  }
  steps.log(gap.title + " · " + gap.source);
  steps.phase("Research");
  const catalog = src.files.filter((p) => !/^(?:examples|tests?|docs|third_party)\//i.test(p));
  const findings = (await steps.decide({
    phase: "Research",
    schema: withList(["approach", "risks", "checks"], "files"),
    prompt: [
      "Read only the supplied data. Do not call tools. Research the chosen gap and public API. Outline a minimal approach and independent correctness checks. Return up to six exact implementation or header paths for investigation. Defer choosing optimizations until the profiler runs. No benchmark claims.",
      JSON.stringify(gap),
      JSON.stringify(workloads),
      src.excerpts([gap.source], 16000),
      catalog.join("\n").slice(0, 85000),
    ].join("\n"),
  })) as Research;
  if (
    !findings?.approach?.trim() ||
    !findings.risks?.trim() ||
    !findings.checks?.trim() ||
    !Array.isArray(findings.files)
  )
    throw new Error("Missing research");
  const files = findings.files.filter((f) => src.files.includes(f)).slice(0, 6);
  if (!files.length) throw new Error("Research did not identify relevant source paths");
  steps.log("Research · " + files.join(", "));
  return { gap, research: { ...findings, files } };
}
