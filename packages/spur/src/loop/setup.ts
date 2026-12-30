/** Before the first item: the branch, the ledger and the backends (Bootstrap). */
import { STEP } from "../core/prompt.js";
import type { Ask } from "./calls.js";
import type { Schemas } from "./schemas.js";
import type { Settings } from "./settings.js";
import type { Backend, Boot } from "./types.js";

export type Ground = Exclude<Awaited<ReturnType<typeof setUp>>, { stopped: unknown }>;

export async function setUp({ settings, schemas, ask, phase, log }: { settings: Settings; schemas: Schemas; ask: Ask; phase(title: string): void; log(message: string): void }) {
  const { target, targetBranch, agents, maxWaves, areas, requestedBackends, allowBuildOnly, deliver, ledger, branchPrefix, remoteOn, localOn, evidenceRoot, namedBackends } = settings;
  const { compute } = settings;
  let law = settings.law;
  /** The backends of this answer that the run can work with. */
  const usableOf = (boot: Boot): Backend[] => (boot.backends ?? []).filter((b) => requestedBackends.includes(b.name) && ((remoteOn && b.remote === true) || (b.toolchain === true && ((localOn && b.device === true) || (allowBuildOnly && b.name !== "cpu")))));
  // Backends named in the arguments are part of the goal: work without one would look finished and is not. The CPU is always there.
  const absentIn = (usable: readonly Backend[]): string[] => namedBackends.filter((name) => name !== "cpu" && !usable.some((b) => b.name === name));
  // ── Bootstrap ────────────────────────────────────────────────────────────────
  phase("Bootstrap");
  const boot = await ask<Boot>(
    law +
      STEP +
      `BOOTSTRAP. Report the repository root and the branch work merges into${targetBranch ? ` (requested: ${targetBranch}; it must exist)` : " (the current branch unless the rules name one)"}. ` +
      `Make sure ${ledger} exists (sections ## pending, ## in_progress, ## done, ## blocked, ## handed_over, ## findings; git ignores it and it is never committed). ` +
      (localOn
        ? `Backends: for each of ${JSON.stringify(requestedBackends)}, check whether the toolchain is installed (nvcc / hipcc / xcrun metal / icpx ...) and the project can be configured for it, and whether a device is present (nvidia-smi / rocm-smi / system_profiler ...). Name the scoped build and test command per backend. `
        : `Backends: for each of ${JSON.stringify(requestedBackends)}, check inside ONE molq smoke job (not on this host) whether the machine has its toolchain (cmake --version, nvcc --version / hipcc ...) and whether the job sees a device of that kind (nvidia-smi / rocm-smi ...). Report device=false for every backend (nothing runs on this host) and remote=true for each one the job can build and run (cpu: whenever the job ran). Name the scoped build and test command per backend. `) +
      (remoteOn && localOn
        ? "Remote compute: if a backend has no device on this host (its toolchain may be missing here too: the cluster's machine brings one), check that the cluster answers (" +
          `${settings.molq.command} cluster get ${compute.cluster || "<none registered>"}; when it does not, the backend is build-only and you say so). ` +
          "Then submit one smoke job (the recipe in REMOTE COMPUTE, running only the device query, e.g. nvidia-smi) and wait for it: only a job that saw the device makes the backend remote=true. "
        : remoteOn
          ? `The smoke job follows the recipe in REMOTE COMPUTE but only queries toolchains and devices; when ${settings.molq.command} cluster get ${compute.cluster || "<none registered>"} fails there is no cluster: then report status blocked. `
          : "") +
      "List leftover worktrees and branches under " +
      branchPrefix +
      " from earlier runs (do not remove them). Return status, summary, branch, backends.",
    { label: "bootstrap", phase: "Bootstrap", schema: schemas.boot },
    // Carried on with other arguments, a run looks again whether they work here; and so it does when it could not start.
    // Decoupled from `ledger` so changing the ledger path does not re-run Bootstrap/molq smoke jobs.
    `bootstrap:${JSON.stringify([requestedBackends, targetBranch, localOn, remoteOn, settings.clusters])}`,
    undefined,
    (kept) => kept.status !== "blocked" && absentIn(usableOf(kept)).length === 0,
  );
  if (boot === null || boot.status === "blocked") return { stopped: { status: "blocked", summary: boot?.summary ?? "bootstrap failed" } };
  // The answer may be that of an earlier part of the run, given before the arguments named another branch.
  const branch = targetBranch || boot.branch || "the current branch";
  const usable = usableOf(boot);
  const where = (b: Backend): string => (localOn && b.device === true ? "local" : remoteOn && (b.remote === true || (!localOn && b.name === "cpu")) ? "remote" : "build-only");
  if (!usable.some((b) => b.name === "cpu")) usable.unshift({ name: "cpu", toolchain: true, device: localOn, remote: !localOn });
  const usableNames = usable.map((b) => b.name);
  const absent = absentIn(usable);
  if (absent.length > 0)
    return {
      stopped: {
        status: "blocked",
        summary: `requested backends are not usable here: ${absent.map((name) => `${name} (${(boot.backends ?? []).find((b) => b.name === name)?.notes || "no toolchain, device or remote job reported"})`).join("; ")}`,
      },
    };
  const runnable = usable.filter((b) => where(b) !== "build-only").map((b) => b.name);
  const remote = usable.filter((b) => where(b) === "remote").map((b) => b.name);
  const remoteNote =
    remote.length > 0
      ? ` REMOTE BACKENDS (molq jobs): ${remote.join(", ")} — their tests and timings run as molq jobs per REMOTE COMPUTE; t_s for them is measured inside the job, and CPU numbers compared with them must come from the same job.`
      : "";
  log(`target ${target}, ${deliver} into ${branch}, backends ${usable.map((b) => `${b.name} (${where(b)})`).join(", ")}, agents ${agents}, census rounds ${maxWaves === Infinity ? "unlimited" : `≤ ${maxWaves}`}`);
  if (areas.length) log(`areas ${areas.map(({ id, name }) => `${id}=${name}`).join("; ")}`);

  law += `EVIDENCE: ${evidenceRoot}/<slug>/ holds what a verification captured. Git ignores it, it is never committed, and no step deletes it (Tack does, after 30 days). `;

  return { branch, usable, usableNames, where, runnable, remote, remoteNote, law };
}
