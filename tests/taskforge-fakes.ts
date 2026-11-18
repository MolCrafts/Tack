/**
 * Stand-ins for the compute-layer CLIs taskforge shells out to, written as
 * small Node executables into a temp directory:
 *
 * - `wisehub compute plan --profile P` ($FAKE_WISEHUB_EXIT forces exit 5 or 6): loads Feature metadata from
 *   $FAKE_WISEHUB_CATALOG and exits 2 when two Features provide the same
 *   capability (the conflict check), else 0.
 * - `molq`: `image prepare` (plan with --dry-run, else a digest reference),
 *   `--json job preview` (returns a rendered script), `--json job submit`
 *   (runs the spec's argv locally and records the outcome), `job status`,
 *   `job cancel`. Every call is appended to $FAKE_MOLQ_LOG.
 */
import { chmodSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { REPO_ROOT } from "./helpers.js";

const YAML = join(REPO_ROOT, "node_modules", "yaml", "dist", "index.js");

const WISEHUB = `#!/usr/bin/env node
const { readFileSync, existsSync } = require("node:fs");
const { join } = require("node:path");
const YAML = require(${JSON.stringify(YAML)});
const args = process.argv.slice(2);
if (args[0] !== "compute" || args[1] !== "plan") { console.error("fake wisehub: unsupported " + args.join(" ")); process.exit(64); }
// Forced outcomes (wisehub README exit codes): 5 uncertain backend outcome, 6 source unavailable.
if (process.env.FAKE_WISEHUB_EXIT) {
  console.error("wisehub: " + (process.env.FAKE_WISEHUB_EXIT === "6" ? "SourceUnavailable: pypi.org/simple/numpy unreadable after 3 retries" : "Harbor TLS unverifiable; outcome uncertain"));
  process.exit(Number(process.env.FAKE_WISEHUB_EXIT));
}
const { dirname, resolve } = require("node:path");
const loadProfile = (path) => {
  const data = YAML.parse(readFileSync(path, "utf8")) || {};
  const parent = data.extends ? loadProfile(resolve(dirname(path), data.extends)) : { features: {} };
  return { ...data, features: { ...parent.features, ...(data.features || {}) } };
};
const profile = loadProfile(args[args.indexOf("--profile") + 1]);
const catalog = process.env.FAKE_WISEHUB_CATALOG || "";
const providers = {};
for (const id of Object.keys(profile.features || {})) {
  const path = join(catalog, id, "devcontainer-feature.json");
  const provides = existsSync(path) ? ((JSON.parse(readFileSync(path, "utf8")).customizations || {}).wisehub || {}).provides || {} : {};
  for (const cap of Object.keys(provides)) (providers[cap] = providers[cap] || []).push(id);
}
const conflicts = Object.entries(providers).filter(([, ids]) => ids.length > 1);
if (conflicts.length > 0) { console.log(JSON.stringify({ error: "conflict", conflicts })); process.exit(2); }
console.log(JSON.stringify({ closure: Object.keys(profile.features || {}) }));
`;

const MOLQ = `#!/usr/bin/env node
const { readFileSync, writeFileSync, appendFileSync, existsSync, mkdirSync } = require("node:fs");
const { spawnSync } = require("node:child_process");
const { join } = require("node:path");
const { createHash } = require("node:crypto");
const args = process.argv.slice(2).filter((a) => a !== "--json");
if (process.env.FAKE_MOLQ_LOG) appendFileSync(process.env.FAKE_MOLQ_LOG, JSON.stringify(process.argv.slice(2)) + "\\n");
const state = process.env.FAKE_MOLQ_STATE || "/tmp/fake-molq-state";
mkdirSync(state, { recursive: true });
const ok = (result) => { console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, result })); process.exit(0); };
const fail = (message, code = 1) => { console.log(JSON.stringify({ jsonrpc: "2.0", id: 1, error: { code: -32000, message } })); process.exit(code); };
const opt = (name) => args[args.indexOf(name) + 1];
const readSpec = (value) => JSON.parse(value.startsWith("@") ? readFileSync(value.slice(1), "utf8") : value);
if (args[0] === "image" && args[1] === "prepare") {
  const profile = readFileSync(opt("--profile"), "utf8");
  const lock = args.includes("--lock") ? JSON.parse(readFileSync(opt("--lock"), "utf8")) : {};
  const key = createHash("sha256").update(profile).digest("hex");
  const family = (/(?:name|family):\\s*(\\S+)/.exec(profile) || [])[1] || "image";
  if (args.includes("--dry-run")) ok({ compose_key: "sha256:" + key, lock, build_request: { Action: "CreateImageBuild", ImageBuild: { Name: "wise-" + family } }, target: "harbor.example/wise/" + family + ":ck-" + key.slice(0, 16), checks: { base_digest: "unverified: tls" } });
  ok({ reference: "harbor.example/wise/" + family + "@sha256:" + key, compose_key: lock.compose_key || "sha256:" + key, capabilities: lock.capabilities || {}, lock, receipt: { fake: true } });
}
if (args[0] === "job" && (args[1] === "preview" || args[1] === "submit")) {
  const spec = readSpec(opt("--spec"));
  const image = spec.execution && spec.execution.container && spec.execution.container.image;
  if (!/@sha256:[0-9a-f]{64}$/.test(image || "")) fail("INVALID_INPUT: container image must be a digest reference", 2);
  // Mirror molq-lavas LavasPlugin.validate.
  if ((spec.resources || {}).time_limit_seconds !== undefined) fail("SCHEDULER_UNSUPPORTED: Lavas jobs have no time-limit field", 2);
  const extra = Object.keys(spec.scheduling || {}).filter((key) => key !== "name");
  if (extra.length > 0) fail("SCHEDULER_UNSUPPORTED: Lavas cannot represent scheduling fields: " + extra.join(", "), 2);
  if (args[1] === "preview") ok({ script: JSON.stringify({ image, argv: spec.execution.units[0].command.argv }, null, 2), run_id: "preview" });
  const runId = createHash("sha256").update(opt("--request-key") || String(Math.random())).digest("hex").slice(0, 12);
  // Emulate molq-lavas isolate: job_dir: the job directory appears at the shared root containing it,
  // read-only mounts show their source at their target root; nothing else is visible.
  const roots = (process.env.FAKE_MOLQ_ROOTS || "").split(":").filter(Boolean);
  const projectRoot = opt("--project-root");
  const rootOf = (path) => roots.find((root) => path === root || path.startsWith(root + "/"));
  const jobRoot = rootOf(projectRoot);
  if (roots.length > 0 && jobRoot === undefined) fail("INVALID_INPUT: project root is not under a shared root", 2);
  const jobDir = join(projectRoot, ".molq", "jobs", runId);
  mkdirSync(jobDir, { recursive: true });
  const map = jobRoot === undefined ? [] : [[jobRoot, jobDir]];
  for (const mount of spec.execution.container.mounts || []) {
    if (rootOf(mount.source) !== mount.target || mount.target === jobRoot || map.some(([t]) => t === mount.target)) fail("SCHEDULER_UNSUPPORTED: mount cannot be placed", 2);
    map.push([mount.target, mount.source]);
  }
  const translate = (text) => map.reduce((acc, [from, to]) => (acc === from ? to : acc.split(from + "/").join(to + "/").split(from + "'").join(to + "'")), text);
  const unit = spec.execution.units[0].command.argv.map(translate);
  const env = Object.assign({}, process.env);
  for (const [key, value] of Object.entries(spec.execution.container.env || {})) env[key] = translate(String(value));
  const cwd = translate(spec.execution.container.workdir || jobRoot || projectRoot);
  mkdirSync(cwd, { recursive: true });
  const done = spawnSync(unit[0], unit.slice(1), { env, cwd, encoding: "utf8" });
  writeFileSync(join(state, runId + ".json"), JSON.stringify({ state: done.status === 0 ? "succeeded" : "failed", exit_code: done.status }));
  ok({ ref: { run_id: runId, native_id: "lv-" + runId, project_root: projectRoot } });
}
if (args[0] === "job" && args[1] === "status") {
  const ref = JSON.parse(opt("--ref"));
  const path = join(state, ref.run_id + ".json");
  if (!existsSync(path)) fail("NOT_FOUND");
  const job = JSON.parse(readFileSync(path, "utf8"));
  ok({ snapshots: [{ state: job.state, raw_state: "JOB_STATE_" + job.state.toUpperCase(), exit_code: job.exit_code }] });
}
if (args[0] === "job" && args[1] === "cancel") ok({ outcome: "accepted" });
fail("fake molq: unsupported " + args.join(" "), 2);
`;

export interface Fakes {
  dir: string;
  wisehub: string;
  molq: string;
}

export function writeFakes(): Fakes {
  const dir = mkdtempSync(join(tmpdir(), "taskforge-fakes-"));
  const wisehub = join(dir, "wisehub");
  const molq = join(dir, "molq");
  writeFileSync(wisehub, WISEHUB.replace("#!/usr/bin/env node", "#!/usr/bin/env node\n// fake"));
  writeFileSync(molq, MOLQ);
  chmodSync(wisehub, 0o755);
  chmodSync(molq, 0o755);
  return { dir, wisehub, molq };
}
