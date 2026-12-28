/** Same scientific version, new grading evidence. Only tests or the declared
 * public inputs may change. Old service records never enter the new delivery. */
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, renameSync, rmSync } from "node:fs";
import { basename, dirname, join, relative, resolve } from "node:path";
import { checkRunContract } from "../flow/author.js";
import { blindServiceReady } from "../flow/blind.js";
import { dropCaches, publishedDigest, stagePackageDigest } from "../flow/digest.js";
import { copySnapshot, fileSha256, listing, writeAtomic } from "../flow/files.js";
import { canonicalSha256, fileText, Real } from "../flow/json.js";
import { isObject, readyTask, type Obj } from "../flow/stage-inputs.js";
import { evaluationPath } from "../flow/validation.js";
import type { TaskforgeConfig } from "../shared/config.js";
import { inside, readJson, writeJson } from "../shared/task.js";
import { reportedRound, writeRound, type RoundPackage, type RoundResult } from "./index.js";
import { serviceReady } from "./service.js";

export interface Scale { scale: number; digest: string }
export interface GradingHistory {
  archived_trials: number;
  archived_core_seconds: number;
  changes: Obj[];
  scales?: Scale[];
  position: number;
}

export function bindScales(task: string, pkg: RoundPackage, raw: unknown): Scale[] {
  if (!pkg.protocol.plan?.repeats || !Array.isArray(raw) || !raw.length || raw.length > 4) throw new Error("scales require controls and 1 to 4 input snapshots");
  const inputs = join(pkg.frozen.root, "environment", "inputs");
  const target = join(task, "work", "scales", `v${pkg.frozen.version}`);
  const values: Scale[] = [];
  for (const item of raw) {
    if (!isObject(item) || typeof item.scale !== "number" || !Number.isSafeInteger(item.scale) || item.scale <= (values.at(-1)?.scale ?? 0) ||
        typeof item.inputs !== "string" || !lstatSync(item.inputs).isDirectory() || !listing(item.inputs).length || inside(item.inputs, target)) {
      throw new Error("each scale needs an increasing positive integer and a nonempty inputs directory");
    }
    const digest = stagePackageDigest(item.inputs);
    if (!values.length && digest !== stagePackageDigest(inputs)) throw new Error("the first scale must match environment/inputs");
    if (values.some((v) => v.digest === digest)) throw new Error("duplicate scale data");
    const dest = join(target, digest);
    if (!existsSync(dest)) copySnapshot(item.inputs, dest);
    if (stagePackageDigest(dest) !== digest) throw new Error("input snapshot changed");
    values.push({ scale: item.scale, digest });
  }
  return values;
}

/** Earlier failed retries of a slot must never become additional scored samples. */
export function regradeTargets(rounds: { r: RoundResult }[]) {
  const targets = new Map<string, RoundResult>();
  for (const { r } of rounds) {
    if (r.status !== "scored" && r.status !== "grading_failed" && r.status !== "pending_verifier") continue;
    const key = JSON.stringify([r.mode, r.model, r.attempt]);
    if (targets.get(key)?.status !== "scored") targets.set(key, r);
  }
  return new Set(targets.values());
}

type Change = { kind: "scale"; reason: string; next: Scale } |
  { kind: "regrade"; reviewer: string; reason: string; evidence_id: string; tests: string };

export function repairRequest(value: unknown): Change {
  if (!isObject(value) || Object.keys(value).length !== 4 ||
      !["reviewer", "reason", "evidence_id", "tests"].every((k) => typeof value[k] === "string" && value[k].trim())) {
    throw new Error("repair requires only reviewer, reason, evidence_id and a replacement tests directory");
  }
  return { kind: "regrade", tests: resolve(String(value.tests)), reviewer: String(value.reviewer),
    reason: String(value.reason), evidence_id: String(value.evidence_id) };
}

export function changePackage(config: TaskforgeConfig, task: string, pkg: RoundPackage, history: GradingHistory,
  rounds: { dir: string; r: RoundResult }[], change: Change, runtime: { solver_harness: string; models: string[]; effort?: string | null }) {
  const { frozen } = pkg;
  const version = dirname(frozen.root);
  const validation = join(version, "trace", "validation");
  const manifestPath = join(task, "inputs", "input-manifest.json");
  const { manifest, questionId } = readyTask(task);
  if (pkg.revision !== `artifacts/${questionId}/v${frozen.version}` || basename(frozen.root) !== "problems" ||
      manifest.final_delivery || manifest.final_freeze || manifest.final_publication || existsSync(join(version, "trace", "final"))) {
    throw new Error("cannot change a delivered or nonstandard revision");
  }
  const reportPath = evaluationPath(version);
  const report = readJson<Obj>(reportPath);
  if (!report || report.package_sha256 !== frozen.digest || report.task_config_sha256 !== pkg.configSha256) throw new Error("missing bound validation report");
  const evidence = fileSha256(reportPath);
  if (change.kind === "regrade" && (change.evidence_id !== evidence || report.routing === "running")) throw new Error("stale or incomplete regrade evidence_id");
  const subtree = change.kind === "scale" ? "environment/inputs" : "tests";
  const replacement = change.kind === "scale" ? join(task, "work", "scales", basename(version), change.next.digest) : change.tests;
  const archiveRoot = join(task, "work", "validation-archive", basename(version));
  if (!lstatSync(replacement).isDirectory() || inside(replacement, archiveRoot)) throw new Error("invalid replacement directory");
  const digest = stagePackageDigest(replacement);
  if (change.kind === "scale" && digest !== change.next.digest) throw new Error("scale snapshot changed");
  if (change.kind === "regrade" && (!lstatSync(join(replacement, "test.sh")).isFile() ||
      !(lstatSync(join(replacement, "test.sh")).mode & 0o111) || digest === stagePackageDigest(join(frozen.root, "tests")))) {
    throw new Error("regrade requires changed tests with an executable test.sh");
  }
  mkdirSync(archiveRoot, { recursive: true });
  const archive = mkdtempSync(join(archiveRoot, "revision-"));
  const stage = join(archive, "next");
  const next = join(stage, "problems");
  const nextValidation = join(stage, "trace", "validation");
  const archived = join(archive, "previous");
  const atif = join(task, "atif", basename(version));
  const oldAtif = join(archive, "atif");
  const previousManifest = join(archive, "input-manifest.json");
  try {
    copySnapshot(manifestPath, previousManifest);
    cpSync(version, stage, { recursive: true, filter: (src) => src !== validation && src !== join(frozen.root, subtree) &&
      src !== join(version, "changelog", "validation-blind.json") });
    copySnapshot(replacement, join(next, subtree));
    if (stagePackageDigest(join(next, subtree)) !== digest) throw new Error("replacement changed during copy");
    dropCaches(next);
    checkRunContract(task, next, pkg.config);
    const sha256 = stagePackageDigest(next);
    const entry = { kind: change.kind, reason: change.reason, reviewer: change.kind === "regrade" ? change.reviewer : undefined,
      previous_sha256: frozen.digest, package_sha256: sha256, evidence_id: evidence, archive: relative(task, archive),
      scale: history.scales?.[history.position]?.scale, previous_scores: rounds.map(({ r }) => r.reward ?? null) };
    const lineage = { ...history, changes: [...history.changes, entry] };
    if (change.kind === "scale") {
      lineage.position++;
      lineage.archived_trials += rounds.reduce((n, { r }) => n + 1 + (r.verifier_retries ?? 0), 0);
      lineage.archived_core_seconds += rounds.reduce((n, { r }) => n + r.core_seconds_reserved!, 0);
    } else {
      // Verifier attempts consume the trial and compute budgets, never the blind quota.
      const targets = regradeTargets(rounds);
      const originals = [report.controls, report.attempts].flat();
      if (originals.length !== rounds.length) throw new Error("report and execution count differ");
      for (const [index, { dir, r }] of rounds.entries()) {
        if (canonicalSha256(reportedRound(r)) !== canonicalSha256(originals[index])) throw new Error("round changed after evaluation");
        const dst = join(nextValidation, relative(validation, dir));
        if (!targets.has(r)) {
          writeRound(dst, { ...r, package_digest: sha256 });
          continue;
        }
        if (!r.submission_sha256 || r.submission_sha256 !== canonicalSha256(listing(join(dir, "artifacts")))) {
          throw new Error("missing or changed sealed submission");
        }
        copySnapshot(join(dir, "artifacts"), join(dst, "artifacts"));
        if (existsSync(join(dir, "logs"))) copySnapshot(join(dir, "logs"), join(dst, "logs"));
        writeRound(dst, { ...r, reason: undefined, status: "pending_verifier", package_digest: sha256, score: undefined, reward: undefined,
          previous_result_sha256: canonicalSha256(r), finished_at: undefined, verifier_run: undefined, verifier_unrun: undefined });
      }
      lineage.archived_trials += targets.size;
      lineage.archived_core_seconds += targets.size * Math.ceil(Number(report.cpus)) * Number(report.verifier_timeout_sec);
    }
    writeJson(join(nextValidation, "lineage.json"), lineage);
    const record = manifest.current_package ?? manifest.initial_package;
    if (!isObject(record) || record.sha256 !== frozen.digest || publishedDigest(frozen.root, frozen.digest) !== frozen.digest) throw new Error("package changed");
    manifest.current_package = { ...record, sha256, previous_sha256: frozen.digest };
    delete manifest.manifest_sha256;
    if (isObject(manifest.validation) && typeof manifest.validation.analysis_threshold === "number") manifest.validation.analysis_threshold = new Real(manifest.validation.analysis_threshold);
    manifest.manifest_sha256 = canonicalSha256(manifest);
    renameSync(version, archived);
    renameSync(stage, version);
    if (existsSync(atif)) renameSync(atif, oldAtif);
    writeAtomic(manifestPath, fileText(manifest));
    const receipt = serviceReady(config, task, { harness: runtime.solver_harness, model: runtime.models[0]!, effort: runtime.effort ?? null });
    blindServiceReady(task, String(receipt.receipt));
  } catch (error) {
    if (existsSync(archived)) {
      if (existsSync(version)) renameSync(version, stage);
      renameSync(archived, version);
      if (existsSync(oldAtif)) renameSync(oldAtif, atif);
      copySnapshot(previousManifest, manifestPath);
    }
    rmSync(archive, { recursive: true, force: true });
    throw error;
  }
}
