import { realpathSync } from "node:fs";
import { isAbsolute, relative, sep } from "node:path";
import { DEFAULT_POLICY, type Policy } from "../benchmark/gates.js";
import type { Selection } from "./extensions.js";
import { parsePipeline, type Pipeline } from "./pipeline.js";

/** Trusted installation data. None of these paths, programs or permissions
 * can be supplied through autodev_run, the panel or a generated patch. */
export interface Deployment {
  target: string;
  branch: string;
  checkout: string;
  evaluator: string;
  labRoot: string;
  workloads: Record<string, string>;
  editable: string[];
  tests: string[];
  publish: boolean;
  local: boolean;
  remote?: { cpus: number };
  policy: Policy;
  attempts: number;
  extensions?: Selection;
  maxAccepted?: number;
}

function strings(input: unknown): input is string[] {
  return Array.isArray(input) && input.length > 0 && input.every((x) => typeof x === "string" && x.trim().length > 0);
}

export function deployments(value: unknown): Deployment[] {
  if (value === undefined) return [];
  if (!Array.isArray(value)) throw new Error("adapters must be a list");
  const seen = new Set<string>();
  return value.map((d: Deployment) => {
    if (
      !d ||
      !/^[\w.-]+\/[\w.-]+$/.test(d.target) ||
      !/^[\w][\w./-]*$/.test(d.branch) ||
      d.branch.includes("..") ||
      !strings(d.editable) ||
      !strings(d.tests) ||
      !d.workloads ||
      !Object.keys(d.workloads).length ||
      Object.entries(d.workloads).some(([k, v]) => !/^[\w-]+$/.test(k) || typeof v !== "string" || !v.trim()) ||
      ![d.checkout, d.evaluator, d.labRoot].every((p) => typeof p === "string" && isAbsolute(p))
    )
      throw new Error("Invalid autodev adapter");
    const checkout = realpathSync(d.checkout);
    const evaluator = realpathSync(d.evaluator);
    const labRoot = realpathSync(d.labRoot);
    for (const a of [checkout, evaluator, labRoot]) {
      for (const b of [checkout, evaluator, labRoot]) {
        if (a !== b && !relative(a, b).startsWith(".." + sep))
          throw new Error("Keep checkout, evaluator and evidence in separate trees");
      }
    }
    if (new Set([checkout, evaluator, labRoot]).size !== 3 || seen.has(checkout))
      throw new Error("Duplicate adapter location");
    seen.add(checkout);
    const policy = { ...DEFAULT_POLICY, ...d.policy };
    const attempts = d.attempts ?? 3;
    const maxAccepted = d.maxAccepted ?? 1;
    if (!Number.isSafeInteger(maxAccepted) || maxAccepted < 1 || maxAccepted > attempts)
      throw new Error("Invalid number of accepted changes");
    if (
      !Number.isSafeInteger(attempts) ||
      attempts < 1 ||
      attempts > 10 ||
      !Number.isSafeInteger(policy.pairs) ||
      policy.pairs < 7 ||
      policy.pairs > 100 ||
      ![policy.minReduction, policy.maxRegression].every((v) => Number.isFinite(v) && v >= 0 && v < 1)
    )
      throw new Error("Invalid attempt or measurement policy");
    if (d.local !== true && !d.remote) throw new Error("Configure a molq target or explicitly allow local execution");
    if (d.remote && (!Number.isSafeInteger(d.remote.cpus) || d.remote.cpus < 1)) throw new Error("Configure the CPU count of a molq job");
    return {
      ...d,
      checkout,
      evaluator,
      labRoot,
      policy,
      attempts,
      maxAccepted,
      local: d.local === true,
      publish: d.publish === true,
    };
  });
}

/** Agent calls of a pipeline at the least, whatever its adapter allows. */
const FEWEST_CALLS = 48;
/** What one attempt asks: which files, the patch, and its inspection (../strategies/patch.ts, ./series.ts). */
const CALLS_PER_ATTEMPT = 3;
/** Rounds of review that change the pull request (../delivery/review.ts). */
const REVIEW_ROUNDS = 3;

/** The agent calls a pipeline can make when every attempt it may take is taken: its cap, which it so never meets by itself. */
export function mostCalls({ pipeline, publish, review }: Pick<Plan, "pipeline" | "publish" | "review">, adapter?: Pick<Deployment, "attempts">): number {
  const attempts = (adapter?.attempts ?? 0) * CALLS_PER_ATTEMPT;
  const discovery = 2;
  return Math.max(discovery + pipeline.length * attempts + (publish ? 1 : 0) + (review ? REVIEW_ROUNDS * (attempts + 1) : 0), FEWEST_CALLS);
}

export interface ResumeFrom {
  runId: string;
  sha256: string;
}
export interface Plan {
  resumeFrom?: ResumeFrom;
  target: string;
  goal: string;
  pipeline: Pipeline;
  publish: boolean;
  review: boolean;
  local: boolean;
}

export function planFor(args: Record<string, unknown>, adapter?: Deployment): Plan {
  const pipeline = parsePipeline(args.pipeline);
  const target = String(args.target ?? "");
  const goal = String(args.goal ?? "").trim();
  const publish = args.deliver === "pr";
  const review = args.review === "superagent";
  const local = (args.compute as { local?: unknown } | undefined)?.local === true;
  if (!goal || goal.length > 4096) throw new Error("A concise goal is required");
  if (
    (args.deliver !== undefined && !["pr", "local"].includes(String(args.deliver))) ||
    args.handoff_label !== undefined ||
    (args.review !== undefined && !review && args.review !== false) ||
    (review && !publish)
  )
    throw new Error("Use deliver=local or pr and optional review=superagent on a PR");
  if (
    (args.evaluation as { trust_repository_benchmarks?: unknown } | undefined)?.trust_repository_benchmarks === true
  ) {
    throw new Error("Pipelines require independent evaluation");
  }
  if (publish && !adapter?.publish) throw new Error("PR delivery requires an enabled installation for this checkout");
  if (
    adapter &&
    (adapter.target !== target || adapter.branch !== args.target_branch || (local ? !adapter.local : !adapter.remote))
  ) {
    throw new Error("Target, branch or compute selection does not match the installed adapter");
  }
  const resumeFrom = args.resume_from as ResumeFrom | undefined;
  if (
    resumeFrom !== undefined &&
    (!adapter ||
      !resumeFrom ||
      pipeline.length !== 1 ||
      pipeline[0] !== "opt" ||
      !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(resumeFrom.runId) ||
      !/^[a-f0-9]{64}$/.test(resumeFrom.sha256))
  ) {
    throw new Error("resume_from requires a previous optimization run ID and its complete evidence SHA-256");
  }
  return {
    target,
    goal,
    pipeline,
    publish,
    review,
    local,
    ...(resumeFrom && { resumeFrom: { runId: resumeFrom.runId, sha256: resumeFrom.sha256 } }),
  };
}
