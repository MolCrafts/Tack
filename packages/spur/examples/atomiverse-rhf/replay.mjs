/**
 * Rebuild and compare two trusted, already-reviewed commits with the built
 * Tack evaluator. Run node replay.mjs adapter.json BASE_SHA HEAD_SHA.
 * This command never edits, pushes, starts a model or opens a PR.
 */
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { deployments } from "../../lib/core/config.js";
import { Repository } from "../../lib/core/repository.js";
import { openStudy } from "../../lib/benchmark/study.js";

const [file, base, head] = process.argv.slice(2);
if (!file || ![base, head].every((s) => /^[a-f0-9]{40}$/.test(s)) || base === head) {
  throw new Error("Usage: node replay.mjs adapter.json BASE_SHA HEAD_SHA (two distinct full commit IDs)");
}
const [config] = deployments([JSON.parse(readFileSync(file, "utf8"))]);
if (!config?.local || !config.workloads["rhf-forces"]) throw new Error("A trusted local RHF evaluator is required");
const stop = new AbortController();
for (const name of ["SIGINT", "SIGTERM"]) process.once(name, () => stop.abort(name));
const repo = new Repository(config, stop.signal);
for (const sha of [base, head]) {
  if ((await repo.git(["rev-parse", "--verify", sha + "^{commit}"])).trim() !== sha)
    throw new Error("Expected commit " + sha);
}
await repo.git(["merge-base", "--is-ancestor", base, head]);
const runId = randomUUID();
const study = await openStudy(
  config,
  {
    sessionId: "manual-replay",
    runId,
    local: true,
    signal: stop.signal,
    log: console.error,
  },
  "rhf-forces",
  base,
  true,
);
try {
  const result = await study.measure(base, head, true, "replay");
  console.log(JSON.stringify({ runId, ...result }, null, 2));
  if (!result.verdict.ok) process.exitCode = 2;
} catch (error) {
  study.close(stop.signal.aborted ? "cancelled" : "failed", String(error));
  throw error;
}
study.close("succeeded");
