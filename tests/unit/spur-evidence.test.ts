import { afterEach, describe, expect, it } from "@rstest/core";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  checkManifest,
  compare,
  DEFAULT_POLICY,
  digest,
  schedule,
  verify,
  type Evidence,
  type Manifest,
} from "../../packages/spur/src/benchmark/gates.ts";
import { auditPerformance } from "../../packages/spur/src/benchmark/audit.ts";
import { treeHash, waitForJob, type Compute } from "../../packages/spur/src/benchmark/execute.ts";
import { deployments, planFor } from "../../packages/spur/src/core/config.ts";
import { parsePipeline, stages } from "../../packages/spur/src/core/pipeline.ts";
import { editable, applyEdits } from "../../packages/spur/src/core/repository.ts";
import { screen } from "../../packages/spur/src/core/series.ts";

const dirs: string[] = [];
function temp() {
  const root = mkdtempSync(join(tmpdir(), "tack-eval-"));
  dirs.push(root);
  return root;
}
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const manifest: Manifest = {
  workload: "x",
  environment: { hardware: "one", compiler: "c++", flags: "-O3", threads: "1" },
  oracle: "independent",
  cases: [
    { id: "a", role: "primary", inputHash: digest("a"), oracleHash: digest("ra"), tolerances: { value: 1e-8 } },
    { id: "b", role: "holdout", inputHash: digest("b"), oracleHash: digest("rb"), tolerances: { value: 1e-8 } },
  ],
};
function observations(after = 85, other = 98) {
  const baseline = "a".repeat(40),
    head = "b".repeat(40),
    contract = digest("contract");
  const trials = schedule(manifest, baseline, head, 9, false);
  const expected = { manifest, baseline, head, contract, trials, policy: DEFAULT_POLICY, tests: ["unit"] };
  const evidence: Evidence = {
    baseline,
    head,
    contract,
    tests: [{ name: "unit", passed: 2, failed: 0, skipped: 0 }],
    samples: trials.map((t) => ({
      ...t,
      ns: t.round === 0 ? 999999 : t.sha === baseline ? 100 : t.caseId === "a" ? after : other,
      errors: { value: 1e-10 },
    })),
  };
  return { expected, evidence };
}

describe("independent evaluation", () => {
  it("rejects missing, repeated or unsupported plans", () => {
    for (const x of [null, "opt", [], ["opt", "dev"], ["dev", "dev"], ["tune"]])
      expect(() => parsePipeline(x)).toThrow();
    expect(stages(parsePipeline(["opt"]), true).map((s) => s.title)).toEqual([
      "Discovery",
      "Research",
      "Baseline",
      "Profile",
      "Opt",
      "Verify",
      "Review",
      "Revise",
      "Delivery",
      "Summary",
    ]);
    expect(stages(parsePipeline(["dev"]), false).map((s) => s.title)).not.toContain("Profile");
    expect(stages(parsePipeline(["dev", "opt"]), false).map((s) => s.title)).toContain("Verify feature");
  });
  it("binds programs, compute and publishing to a trusted registration", () => {
    const args = {
      target: "a/b",
      target_branch: "dev",
      goal: "improve cpu",
      pipeline: ["opt"],
      compute: { local: true },
    };
    const d = {
      target: "a/b",
      branch: "dev",
      checkout: temp(),
      evaluator: temp(),
      labRoot: temp(),
      tests: ["unit"],
      editable: ["src/"],
      workloads: { x: "case" },
      local: true,
    };
    const [adapter] = deployments([d]);
    expect(planFor(args, adapter).publish).toBe(false);
    // A review needs no pull request.
    expect(planFor({ ...args, review: "rein" }, adapter)).toMatchObject({ review: true, publish: false });
    for (const overrides of [
      { deliver: "pr", publish: true },
      { deliver: "merge" },
      { evaluation: { trust_repository_benchmarks: true } },
      { compute: {} },
      { target: "a/c" },
    ]) {
      expect(() => planFor({ ...args, ...overrides }, adapter)).toThrow();
    }
    expect(() => deployments([{ ...d, evaluator: d.checkout }])).toThrow();
    expect(() => deployments([{ ...d, policy: { pairs: 6 } }])).toThrow();
    expect(() => deployments([{ ...d, local: false }])).toThrow();
  });
  it("hashes the entire adapter and rejects symlinks", () => {
    const dir = temp();
    writeFileSync(join(dir, "evaluate"), "version");
    mkdirSync(join(dir, "inputs"));
    const before = treeHash(dir);
    writeFileSync(join(dir, "inputs", "a"), "changed");
    expect(treeHash(dir)).not.toBe(before);
    symlinkSync(dir, join(dir, "escape"));
    expect(() => treeHash(dir)).toThrow(/link/);
  });
  it("requires separate inputs, an independent oracle and a holdout for timing", () => {
    checkManifest(manifest, "x", true);
    const bad = structuredClone(manifest);
    bad.cases[1]!.inputHash = bad.cases[0]!.inputHash;
    expect(() => checkManifest(bad, "x", true)).toThrow();
    bad.cases.pop();
    expect(() => checkManifest(bad, "x", true)).toThrow();
    checkManifest(bad, "x", false);
    bad.cases[0]!.tolerances.value = NaN;
    expect(() => checkManifest(bad, "x", false)).toThrow();
  });
  it("interleaves pairs, excludes warm-ups, and uses paired bootstrap bounds", () => {
    const { expected, evidence } = observations();
    expect(expected.trials.slice(2, 6).map((t) => t.sha)).toEqual([
      expected.baseline,
      expected.head,
      expected.head,
      expected.baseline,
    ]);
    const result = verify(evidence, expected);
    expect(result.ok).toBe(true);
    expect(result.comparisons[0]!.reduction).toBeCloseTo(0.15);
    expect(result.comparisons[0]!.pairs).toBe(9);
    expect(result.comparisons[0]!.ci95[0]).toBeCloseTo(0.15);
    expect(result.rawTimes?.a?.length).toBe(9);
    const sample = [1, 2, 3, 100, 200, 300, 400];
    expect(
      compare(
        sample,
        sample.map((x) => x * 0.75),
      ).reduction,
    ).toBeCloseTo(0.25);
    expect(() => compare([1], [1])).toThrow();
    expect(() => schedule(manifest, "a", "b", 6, true)).toThrow();
  });
  it("blocks noisy, sub-threshold or regressing changes, even if an agent claims a pass", () => {
    for (const [primary, holdout] of [
      [96, 100],
      [70, 104],
      [100, 80],
    ] as const) {
      const { expected, evidence } = observations(primary, holdout);
      expect(verify({ ...evidence, ...{ passed: true } }, expected).ok).toBe(false);
    }
    const { expected, evidence } = observations(90);
    for (const s of evidence.samples) if (s.sha === expected.head && s.round % 2 === 0) s.ns = 120;
    expect(verify(evidence, expected).ok).toBe(false);
  });
  it("reconstructs the schedule offline and ignores any saved verdict", () => {
    const { expected, evidence } = observations(99);
    const definition = {
      base: expected.baseline,
      manifest,
      policy: DEFAULT_POLICY,
      evaluator: digest("kit"),
      tests: expected.tests,
    };
    const contract = digest(JSON.stringify(definition));
    const text = JSON.stringify({ ...definition, contract });
    const input = { ...expected, contract, base: definition.base, workload: "x" };
    const data = { ...evidence, contract, evaluatorHash: definition.evaluator, op: "measure" };
    const record = Buffer.from(JSON.stringify({ input, data, verdict: { ok: true } }));
    expect(auditPerformance(text, record, digest(record), expected.head).ok).toBe(false);
    expect(() => auditPerformance(text, record, digest(record), expected.baseline)).toThrow();
    expect(() => auditPerformance(text, record, digest("tampered"), expected.head)).toThrow();
    expect(() => auditPerformance(text.replace("0.05", "0.01"), record, digest(record), expected.head)).toThrow();
  });
  it("refuses missing, forged, non-finite, reordered and stale evidence", () => {
    const faults: Array<(e: Evidence) => void> = [
      (e) => (e.head = "old"),
      (e) => (e.baseline = "other"),
      (e) => (e.contract = "changed"),
      (e) => e.samples.pop(),
      (e) => e.samples.reverse(),
      (e) => (e.samples[1]!.ns = NaN),
      (e) => (e.samples[0]!.errors = {}),
      (e) => (e.samples[1]!.errors.value = Infinity),
      (e) => (e.samples[3]!.errors.value = 1e-7),
      (e) => (e.tests[0]!.skipped = 1),
      (e) => (e.tests[0]!.failed = 1),
      (e) => (e.tests[0]!.passed = 0),
      (e) => (e.tests = []),
    ];
    for (const corrupt of faults) {
      const { expected, evidence } = observations();
      corrupt(evidence);
      expect(() => verify(evidence, expected)).toThrow();
    }
  });
  it("rejects non-source edits, altered benchmarks, ambiguous anchors and introduced clock probes", () => {
    for (const file of [
      "/src/x.cpp",
      "src/../x.cpp",
      "src/CMakeLists.txt",
      "src/benchmarks/n.cpp",
      "src/.env",
      "tests/x.cpp",
    ])
      expect(editable(file, ["src/"])).toBe(false);
    expect(editable("src/x.cpp", ["src/"])).toBe(true);
    const edit = { path: "src/x.cpp", before: "old", after: "new" };
    expect(() => applyEdits("old old", [edit])).toThrow();
    expect(applyEdits("old", [edit])).toBe("new");
    expect(() => screen("+ const auto t = clock_gettime();")).toThrow();
  });
  it("uses the compute ledger and propagates cancellation", async () => {
    let cancelled = "";
    const job = { id: "j", state: "running" };
    const compute: Compute = {
      submit: async () => job,
      get: () => job,
      onChange: () => () => {},
      cancel: async (id) => (cancelled = id),
    };
    const stop = new AbortController();
    const waiting = waitForJob(compute, job, stop.signal);
    stop.abort();
    await expect(waiting).rejects.toThrow(/cancelled/);
    expect(cancelled).toBe("j");
    job.state = "completed";
    await waitForJob(compute, job, new AbortController().signal);
    job.state = "lost";
    await expect(waitForJob(compute, job, new AbortController().signal)).rejects.toThrow();
  });
});
