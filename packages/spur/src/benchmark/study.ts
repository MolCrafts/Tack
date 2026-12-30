import { readFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { join } from "node:path";
import { openWorkspace, writeAtomic, type Execution } from "@tack/lab";
import type { Deployment } from "../core/config.js";
import { Evaluator, type Runtime } from "./execute.js";
import { checkManifest, digest, schedule, verify, type Evidence, type Manifest, type Verdict } from "./gates.js";

const AUTHOR = { id: "tack-spur", type: "software" as const, name: "Tack Spur" };
export interface Reference {
  ref: string;
  sha256: string;
  execution: string;
}
export interface Measurement {
  verdict: Verdict;
  evidence: Reference;
}
export interface Study {
  contract: string;
  manifest: Manifest;
  profile(sha: string): Promise<string>;
  measure(baseline: string, head: string, timing: boolean, stage: string): Promise<Measurement>;
  record(stage: string, data: unknown): Reference;
  close(status: "succeeded" | "failed" | "cancelled", reason?: string): void;
}

/** A Molab run per series. Immutable products include the full observation
 * vectors and the decisions that rejected candidates, not just the winner. */
export async function openStudy(
  config: Deployment,
  runtime: Runtime,
  workload: string,
  base: string,
  timing: boolean,
): Promise<Study> {
  const executor = new Evaluator(config, runtime);
  const run = openWorkspace(config.labRoot)
    .project("spur")
    .experiment("performance-series", { description: "Independent Spur verification" })
    .run({ workload, base: base.slice(0, 12), series: runtime.runId });
  const execution: Execution = run.start({
    createdBy: AUTHOR,
    workflowName: "spur-series",
    executor: {
      plugin: "@tack/spur",
      workflow_run: runtime.runId,
      dsh_session_id: runtime.sessionId,
      base,
      evaluator: executor.hash,
    },
  });
  const stop = execution.keepAlive();
  let seq = 0;
  const record = (stage: string, value: unknown) => {
    const text = JSON.stringify(value, null, 2) + "\n";
    const hash = digest(text);
    const title = [execution.id, ++seq, stage, hash.slice(0, 12)].join("-");
    const source = join(execution.dir, "out", title + ".json");
    writeAtomic(source, text);
    execution.task(title, { status: "completed", type: "evidence" });
    const asset = execution.asset({
      title,
      source,
      createdBy: AUTHOR,
      mediaType: "application/json",
      task: title,
      tags: { sha256: hash, stage },
    });
    if (digest(readFileSync(asset.path)) !== hash) throw new Error("Molab asset digest mismatch");
    execution.log(stage + " " + asset.ref + " " + hash);
    runtime.log(stage + " · " + asset.ref + " · " + hash.slice(0, 12));
    return { ref: asset.ref, sha256: hash, execution: execution.ref };
  };
  const close: Study["close"] = (status, reason) => {
    try {
      execution.seal(status, reason);
    } finally {
      stop();
      executor.cleanup();
    }
  };
  try {
    const response = await executor.request<{ manifest: Manifest }>("prepare", { workload, base });
    const manifest = response.manifest;
    checkManifest(manifest, workload, timing);
    const definition = { base, manifest, policy: config.policy, evaluator: executor.hash, tests: config.tests };
    const contract = digest(JSON.stringify(definition));
    record("contract", { ...definition, contract });
    const assess = async (baseline: string, head: string, measure: boolean, stage: string, profile = false) => {
      const trials = measure
        ? schedule(manifest, baseline, head, config.policy.pairs, randomInt(2) === 1)
        : manifest.cases.map((c) => ({ caseId: c.id, sha: head, round: 0 }));
      const expected = {
        manifest,
        contract,
        baseline,
        head,
        tests: config.tests,
        policy: measure ? config.policy : undefined,
        trials,
      };
      const op = profile ? "profile" : measure ? "measure" : "check";
      const input = { workload, base, baseline, head, contract, trials, manifest };
      let data: (Evidence & { profile?: string }) | undefined;
      try {
        data = await executor.request<Evidence & { profile?: string }>(op, input);
        const verdict = verify(data, expected);
        if (profile && !data.profile?.trim()) throw new Error("No independent CPU profile");
        const evidence = record(stage, { input, data, verdict });
        for (const row of verdict.comparisons) {
          execution.scalar("time_reduction", row.reduction, seq, { task: stage, case_id: row.caseId, head });
        }
        return { verdict, evidence, profile: data.profile };
      } catch (error) {
        record(stage + "-failed", { input, data, error: String(error) });
        throw error;
      }
    };
    return {
      contract,
      manifest,
      record,
      close,
      profile: async (sha) => (await assess(sha, sha, false, "profile", true)).profile!,
      measure: (baseline, head, measure, stage) => assess(baseline, head, measure, stage),
    };
  } catch (error) {
    close(runtime.signal.aborted ? "cancelled" : "failed", String(error));
    throw error;
  }
}
