/**
 * Deterministic GitHub CI failure classification and pre-commit evolution advisor.
 * Keeps `.pre-commit-config.yaml` fast and effective:
 * - Only deterministic static/format/contract failures recurring >= 2 times belong in `pre-commit` (<= 5s).
 * - Semantic build/test failures go to `Repair` / `Reconcile` or affected-only `pre-push`.
 * - Infra/flaky failures are retried (`gh run rerun --failed`), never added to `pre-commit`.
 */

export type CiFailureKind = "static" | "semantic" | "env" | "infra";

export interface CiCheck {
  name: string;
  conclusion: string;
  log?: string;
}

export interface CiDiagnosis {
  name: string;
  kind: CiFailureKind;
  action: "fix_and_consider_precommit" | "repair_code" | "fix_env_gap" | "rerun_failed";
  summary: string;
  /** Stable kebab-case finding key for Retro `sightings` (Rule of Two). */
  findingKey: string;
}

const INFRA_PATTERNS = [
  /\b(?:runner|job)\s+(?:was\s+)?(?:cancelled|timed out|lost)\b/i,
  /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|HTTP 50[234]|502 Bad Gateway|503 Service Unavailable|504 Gateway Timeout)\b/i,
  /\bAPI rate limit exceeded\b/i,
  /\bno space left on device\b/i,
  /\b(?:OOM|out of memory|exit code 137|killed)\b/i,
  /\bThe hosted runner\b/i,
];

const STATIC_PATTERNS = [
  /\b(?:lint|rslint|eslint|ruff|flake8|mypy|clang-format|prettier|biome|format(?:ting)?)\b/i,
  /\b(?:typecheck|tsc|TS\d{4})\b/i,
  /\b(?:workflow-policy|check-workflows|check-yaml|check-json|trailing-whitespace|end-of-file|merge-conflict)\b/i,
  /\b(?:pre-commit|hygiene check failed|Q1 violated)\b/i,
];

const ENV_PATTERNS = [
  /\b(?:playwright|chromium|xvfb|lib\S+\.so\.\d+|cannot open shared object)\b/i,
  /\b(?:ENOENT|command not found|No such file or directory).*(?:linux|ubuntu|apt|brew|cuda|nvcc)\b/i,
  /\bcase-sensitive\b/i,
];

const slugify = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48) || "ci-check";

export function classifyCiFailure(name: string, log = ""): CiFailureKind {
  const combined = `${name}\n${log}`;
  if (INFRA_PATTERNS.some((p) => p.test(combined))) return "infra";
  if (STATIC_PATTERNS.some((p) => p.test(combined))) return "static";
  if (ENV_PATTERNS.some((p) => p.test(combined))) return "env";
  return "semantic";
}

export function diagnoseCiChecks(checks: readonly CiCheck[]): CiDiagnosis[] {
  return checks
    .filter((c) => !["success", "skipped", "neutral"].includes(c.conclusion.toLowerCase()))
    .map((check) => {
      const kind = classifyCiFailure(check.name, check.log);
      const firstErr = (check.log ?? "")
        .split("\n")
        .map((l) => l.trim())
        .find((l) => /error|fail|violated|TS\d{4}/i.test(l));
      const action: CiDiagnosis["action"] =
        kind === "static"
          ? "fix_and_consider_precommit"
          : kind === "infra"
            ? "rerun_failed"
            : kind === "env"
              ? "fix_env_gap"
              : "repair_code";
      return {
        name: check.name,
        kind,
        action,
        summary: firstErr ?? `${check.name} ended with ${check.conclusion}`,
        findingKey: `ci-${kind}-${slugify(check.name)}`,
      };
    });
}

/**
 * Rule of Two + speed-budget gate: only propose adding a hook to `.pre-commit-config.yaml`
 * when a deterministic static failure has recurred at least twice.
 */
export function shouldProposePreCommitRule(diagnosis: CiDiagnosis, occurrences: number): boolean {
  return diagnosis.kind === "static" && occurrences >= 2;
}
