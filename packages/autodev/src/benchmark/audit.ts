import {
  checkManifest,
  digest,
  schedule,
  verify,
  type Evidence,
  type Manifest,
  type Policy,
  type Trial,
} from "./gates.js";

/** Verify exact evidence bytes against a published digest and replay the
 * performance gates offline. Never use the saved verdict or run target code. */
export function auditPerformance(contractText: string, artifact: Buffer, sha256: string, head: string) {
  if (digest(artifact) !== sha256 || !/^[a-f0-9]{40}$/.test(head))
    throw new Error("Evidence checksum or expected head SHA is invalid");
  const { contract, ...definition } = JSON.parse(contractText) as {
    base: string;
    manifest: Manifest;
    policy: Policy;
    evaluator: string;
    tests: string[];
    contract: string;
  };
  if (digest(JSON.stringify(definition)) !== contract) throw new Error("Invalid contract digest");
  const { manifest, policy, tests } = definition;
  const { input, data } = JSON.parse(artifact.toString("utf8")) as {
    input: {
      workload: string;
      manifest: Manifest;
      baseline: string;
      head: string;
      contract: string;
      base: string;
      trials: Trial[];
    };
    data: Evidence & { evaluatorHash: string; op: string };
  };
  if (
    input.contract !== contract ||
    input.base !== definition.base ||
    data.evaluatorHash !== definition.evaluator ||
    input.head !== head ||
    data.op !== "measure" ||
    input.baseline === head ||
    !/^[a-f0-9]{40}$/.test(input.baseline) ||
    JSON.stringify(input.manifest) !== JSON.stringify(manifest) ||
    ![policy.minReduction, policy.maxRegression].every((v) => Number.isFinite(v) && v >= 0 && v < 1)
  )
    throw new Error("Evidence and workload contract do not match");
  checkManifest(manifest, input.workload, true);
  const trials = schedule(manifest, input.baseline, head, policy.pairs, input.trials[0]?.sha !== head);
  if (JSON.stringify(trials) !== JSON.stringify(input.trials)) throw new Error("Unexpected pairing or trial order");
  return verify(data, { manifest, contract, baseline: input.baseline, head, tests, policy, trials });
}
