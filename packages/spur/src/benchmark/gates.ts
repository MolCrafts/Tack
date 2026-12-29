import { createHash } from "node:crypto";

export type Role = "primary" | "holdout";
export interface Case {
  id: string;
  role: Role;
  inputHash: string;
  oracleHash: string;
  tolerances: Record<string, number>;
}
export interface Manifest {
  workload: string;
  reproduction?: string;
  environment: Record<string, string>;
  oracle: string;
  cases: Case[];
}
export interface Trial {
  caseId: string;
  sha: string;
  round: number;
}
export interface Sample extends Trial {
  ns: number;
  /** Max absolute errors computed by the external adapter, not the program under test. */
  errors: Record<string, number>;
}
export interface TestReport {
  name: string;
  passed: number;
  failed: number;
  skipped: number;
}
export interface Evidence {
  baseline: string;
  head: string;
  contract: string;
  tests: TestReport[];
  samples: Sample[];
}
export interface Comparison {
  caseId: string;
  role: Role;
  pairs: number;
  beforeMs: number;
  afterMs: number;
  reduction: number;
  ci95: [number, number];
  maxErrors: Record<string, number>;
}
export interface Policy {
  pairs: number;
  minReduction: number;
  maxRegression: number;
}
export const DEFAULT_POLICY: Policy = { pairs: 9, minReduction: 0.05, maxRegression: 0.03 };
export const digest = (data: string | Buffer) => createHash("sha256").update(data).digest("hex");

export function checkManifest(manifest: Manifest, workload: string, timing: boolean): void {
  if (
    !manifest ||
    manifest.workload !== workload ||
    !manifest.oracle?.trim() ||
    !["hardware", "compiler", "flags", "threads"].every((k) => manifest.environment?.[k]?.trim()) ||
    !Array.isArray(manifest.cases) ||
    !manifest.cases.some((c) => c.role === "primary") ||
    (timing && !manifest.cases.some((c) => c.role === "holdout"))
  )
    throw new Error("Incomplete workload, environment or holdout");
  const inputs = new Set<string>();
  const ids = new Set<string>();
  for (const item of manifest.cases) {
    if (
      !/^[a-zA-Z0-9_-]+$/.test(item.id) ||
      !["primary", "holdout"].includes(item.role) ||
      ids.has(item.id) ||
      inputs.has(item.inputHash) ||
      ![item.inputHash, item.oracleHash].every((hash) => /^[a-f0-9]{64}$/.test(hash)) ||
      !Object.keys(item.tolerances).length ||
      Object.values(item.tolerances).some((n) => !Number.isFinite(n) || n < 0)
    ) {
      throw new Error("Invalid or duplicate input, oracle or tolerance");
    }
    inputs.add(item.inputHash);
    ids.add(item.id);
  }
}

export function schedule(
  manifest: Manifest,
  baseline: string,
  head: string,
  pairs: number,
  startWithHead: boolean,
): Trial[] {
  if (!Number.isInteger(pairs) || pairs < 7 || pairs > 100) throw new Error("Expected 7–100 independent pairs");
  const trials: Trial[] = [];
  for (const c of manifest.cases) {
    // Round zero warms both binaries. Keep its correctness observations.
    for (let round = 0; round <= pairs; round++) {
      const order = (round % 2 === 1) === startWithHead ? [head, baseline] : [baseline, head];
      trials.push(...order.map((sha) => ({ caseId: c.id, sha, round })));
    }
  }
  return trials;
}

function median(values: number[]) {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

/** Bootstrap the median paired fractional time saving. A fixed PRNG makes audits reproducible. */
export function compare(before: number[], after: number[]) {
  if (
    before.length < 7 ||
    after.length !== before.length ||
    [...before, ...after].some((x) => !Number.isFinite(x) || x <= 0)
  ) {
    throw new Error("Missing paired observations");
  }
  const reductions = before.map((x, i) => 1 - after[i]! / x);
  let seed = 0x65cc431f;
  const replicates = Array.from({ length: 10000 }, () =>
    median(
      reductions.map(() => {
        seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
        return reductions[Math.floor((seed / 2 ** 32) * reductions.length)]!;
      }),
    ),
  ).sort((a, b) => a - b);
  const ci95: [number, number] = [replicates[249]!, replicates[9749]!];
  return {
    pairs: before.length,
    beforeMs: median(before) / 1e6,
    afterMs: median(after) / 1e6,
    reduction: median(reductions),
    ci95,
  };
}

export function checkTests(tests: TestReport[], required: string[]) {
  if (
    !required.length ||
    !Array.isArray(tests) ||
    !required.every((name) => tests.some((test) => test.name === name)) ||
    new Set(tests.map((t) => t.name)).size !== tests.length ||
    tests.some((t) => !Number.isSafeInteger(t.passed) || t.passed <= 0 || t.failed !== 0 || t.skipped !== 0)
  ) {
    throw new Error("Incomplete or failing regression checks");
  }
}

/** The schedule, thresholds, required tests and oracle live on the host. No accept flag crosses the boundary. */
export function verify(
  data: Evidence,
  expected: {
    manifest: Manifest;
    contract: string;
    baseline: string;
    head: string;
    tests: string[];
    policy?: Policy;
    trials: Trial[];
  },
) {
  const { manifest, baseline, head, contract, policy, trials } = expected;
  if (
    !data ||
    data.baseline !== baseline ||
    data.head !== head ||
    data.contract !== contract ||
    !Array.isArray(data.samples) ||
    data.samples.length !== trials.length ||
    !trials.length
  ) {
    throw new Error("Evidence does not match the pinned revisions, contract or sample count");
  }
  checkTests(data.tests, expected.tests);
  const maxima = new Map<string, Record<string, number>>();
  for (const [index, trial] of trials.entries()) {
    const sample = data.samples[index]!;
    const item = manifest.cases.find((c) => c.id === trial.caseId);
    if (
      !sample ||
      !item ||
      sample.sha !== trial.sha ||
      sample.round !== trial.round ||
      sample.caseId !== trial.caseId ||
      !Number.isSafeInteger(sample.ns) ||
      sample.ns <= 0
    )
      throw new Error("Invalid, reordered or stale sample " + index);
    const worst = maxima.get(item.id) ?? Object.create(null);
    for (const [metric, limit] of Object.entries(item.tolerances)) {
      const error = sample.errors?.[metric];
      if (error === undefined || !Number.isFinite(error) || error < 0 || error > limit) {
        throw new Error(`Oracle mismatch on ${item.role} for ${metric} (${error}, tolerance ${limit})`);
      }
      worst[metric] = Math.max(worst[metric] ?? 0, error);
    }
    maxima.set(item.id, worst);
  }
  const comparisons: Comparison[] = [];
  const rawTimes: Record<string, number[][]> = Object.create(null);
  const reasons: string[] = [];
  for (const c of manifest.cases) {
    if (!maxima.has(c.id)) throw new Error("Missing oracle observations");
    if (!policy) continue;
    const times = (sha: string) =>
      data.samples.filter((s) => s.caseId === c.id && s.sha === sha && s.round > 0).map((s) => s.ns);
    const before = times(baseline);
    const after = times(head);
    const stats = compare(before, after);
    rawTimes[c.id] = before.map((n, i) => [n / 1e6, after[i]! / 1e6]);
    if (stats.pairs !== policy.pairs) throw new Error("Incorrect pair count");
    comparisons.push({ caseId: c.id, role: c.role, ...stats, maxErrors: maxima.get(c.id)! });
    if (c.role === "primary" && (stats.reduction + 1e-12 < policy.minReduction || stats.ci95[0] <= 0))
      reasons.push("Primary saving below threshold or indistinguishable from noise");
    if (c.role === "holdout" && stats.ci95[1] < -policy.maxRegression - 1e-12)
      reasons.push("Confirmed holdout regression");
  }
  return {
    ok: !reasons.length,
    reasons,
    comparisons,
    rawTimes: policy ? rawTimes : undefined,
    tests: data.tests,
    head,
    baseline,
    contract,
  };
}
export type Verdict = ReturnType<typeof verify>;
