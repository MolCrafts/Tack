import { lstatSync, readFileSync } from "node:fs";
import { basename, join } from "node:path";
import { assetSlug, openWorkspace, readDoc, type Execution } from "@tack/lab";
import type { ResumeFrom } from "../core/config.js";
import type { Repository, Patch } from "../core/repository.js";
import { readGap } from "../discovery/gaps.js";
import type { Snapshot } from "../discovery/source.js";
import type { Research } from "../strategies/patch.js";
import { auditPerformance } from "./audit.js";
import { digest, verify } from "./gates.js";

function artifacts(execution: Execution) {
  const files = new Map<string, { bytes: Buffer; ref: string; sha256: string; execution: string }>();
  const { run, id } = execution;
  for (const task of execution.journal().task_configs) {
    if (task.task_type !== "evidence" || task.status !== "completed") continue;
    const title = String(task.task_id);
    if (!/^e\d+-\d+-[a-z0-9-]+-[a-f0-9]{12}$/.test(title)) throw new Error("Invalid evidence task");
    const dir = join(run.experiment.dir, "assets", assetSlug(title, basename(run.dir)));
    const meta = JSON.parse(readFileSync(join(dir, "asset.json"), "utf8"));
    if (
      meta.origin?.run_id !== run.id ||
      meta.origin.execution_id !== id ||
      meta.origin.task !== title ||
      meta.file !== title + ".json" ||
      meta.created_by?.id !== "tack-autodev"
    )
      throw new Error("Wrong Molab asset origin");
    const path = join(dir, meta.file);
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > 32 * 1024 * 1024) throw new Error("Invalid saved evidence file");
    const bytes = readFileSync(path);
    const sha256 = digest(bytes);
    const stage = meta.tags.stage;
    if (
      meta.content?.digest !== "sha256:" + sha256 ||
      meta.tags.sha256 !== sha256 ||
      !title.endsWith("-" + stage + "-" + sha256.slice(0, 12)) ||
      files.has(stage)
    )
      throw new Error("Ambiguous or altered evidence");
    files.set(stage, { bytes, ref: "molab:asset/" + meta.id, sha256, execution: execution.ref });
  }
  return files;
}

/** Recover only a single opt patch whose independent measurement finished
 * before final verification was interrupted. No caller-selected files, SHAs,
 * commands, saved decisions or partial timing samples are executed or trusted. */
export async function restoreCandidate(repo: Repository, src: Snapshot, from: ResumeFrom, sessionId: string) {
  const { labRoot, workloads } = repo.config;
  const experiment = openWorkspace(labRoot).project("autodev").experiment("performance-series");
  const matches = experiment.runs().filter((run) => {
    const params = readDoc(join(run.dir, "index.md"))?.record.parameters as
      | { series?: string; base?: string }
      | undefined;
    return params?.series === from.runId && params.base === src.sha.slice(0, 12);
  });
  const execution = matches.length === 1 && matches[0]!.latest();
  if (!execution || !execution.sealed || !["cancelled", "failed", "interrupted"].includes(execution.status)) {
    throw new Error("Expected a sealed interrupted optimization at this base");
  }
  const executor = execution.record().executor as Record<string, unknown>;
  if (
    executor?.plugin !== "@tack/autodev" ||
    executor.workflow_run !== from.runId ||
    executor.base !== src.sha ||
    executor.dsh_session_id !== sessionId
  )
    throw new Error("Resume in the original session at the original commit");
  const files = artifacts(execution);
  const stage = [...files].find(([k, v]) => /^opt-\d+$/.test(k) && v.sha256 === from.sha256)?.[0];
  if (!stage || !files.has("final-failed") || files.has("final") || files.has("pr") || files.has("review")) {
    throw new Error("Expected a measured candidate interrupted before delivery");
  }
  const read = (name: string) => JSON.parse(files.get(name)!.bytes.toString("utf8"));
  const identity = read("discovery");
  const gap = readGap(identity.gap, Object.keys(workloads));
  const research = identity.research as Research;
  if (
    identity.base !== src.sha ||
    JSON.stringify(identity.pipeline) !== '["opt"]' ||
    gap.quote.trim().length < 8 ||
    !src.read(gap.source).includes(gap.quote) ||
    !Array.isArray(research.files) ||
    !research.files.every((f) => src.files.includes(f))
  )
    throw new Error("Discovery no longer matches the source");
  const { parent, proposed, patch, diff } = read(stage + "-proposal") as {
    parent: string;
    proposed: string;
    patch: Patch;
    diff: string;
  };
  const { bytes, ...evidence } = files.get(stage)!;
  const verdict = auditPerformance(files.get("contract")!.bytes.toString("utf8"), bytes, from.sha256, proposed);
  const { manifest, contract, evaluator, tests } = read("contract");
  const pending = read("final-failed").input;
  if (
    !verdict.ok ||
    verdict.baseline !== src.sha ||
    parent !== src.sha ||
    manifest.workload !== gap.workload ||
    executor.evaluator !== evaluator ||
    pending.head !== proposed ||
    pending.baseline !== src.sha ||
    pending.contract !== contract
  ) {
    throw new Error("Unverified candidate or changed baseline");
  }
  const { data } = read("profile");
  verify(data, {
    baseline: src.sha,
    head: src.sha,
    contract,
    tests,
    manifest,
    trials: manifest.cases.map(({ id }: { id: string }) => ({ caseId: id, sha: src.sha, round: 0 })),
  });
  if (!data.profile?.trim() || data.op !== "profile" || data.evaluatorHash !== evaluator)
    throw new Error("Invalid prior profile");
  await repo.propose(src.sha, patch, proposed);
  if ((await repo.diff(src.sha, proposed)) !== diff) throw new Error("Saved diff no longer matches the commit");
  return { gap, research, profile: String(data.profile), contract, stage, evidence, proposed, patch, diff };
}
