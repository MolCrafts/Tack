/** Before the first item, by program: whether this checkout can take a run at all, the branch work merges into, and the backends the run can work with. */
import { onThisMachine, type Devices } from "./backends.js";
import type { Repository } from "./git.js";
import { freeBytes, mib } from "./health.js";
import type { Journal } from "./journal.js";
import type { Settings } from "./settings.js";
import type { Backend } from "./types.js";

export type Ground = Exclude<Awaited<ReturnType<typeof setUp>>, { stopped: unknown }>;

/** Where the journal keeps the branch of the run: somebody may have checked out another one when it is carried on. */
const BRANCH = "target-branch";
/** With less free on the checkout's disk no run starts. */
const MIN_FREE = 512 * 1024 ** 2;

export async function setUp({ settings, repository, journal, cwd, devices = onThisMachine, log }: { settings: Settings; repository: Repository; journal: Journal; cwd: string; devices?: Devices; log(message: string): void }) {
  const { target, targetBranch, agents, maxWaves, areas, requestedBackends, namedBackends, allowBuildOnly, deliver, remoteOn, localOn, compute, law } = settings;
  const blocked = (summary: string) => ({ stopped: { status: "blocked", summary } });
  const free = freeBytes(cwd);
  if (free < MIN_FREE) return blocked(`preflight: low disk space on ${cwd} (${mib(free)} MiB free, need at least ${mib(MIN_FREE)} MiB)`);
  const problem = await repository.preflight?.(targetBranch || undefined, settings.merge !== undefined);
  if (problem !== undefined) return blocked(`preflight: ${problem}`);
  const cluster = remoteOn && compute.cluster !== "";
  if (!localOn && !cluster) return blocked("nothing may be computed on this host, and molq has no default cluster and the run names none");
  const kept = journal.answer(BRANCH)?.value as string | undefined;
  const branch = targetBranch || kept || (await repository.current?.()) || "the current branch";
  if (kept !== branch) journal.write({ e: "answer", key: BRANCH, value: branch });

  const looked = await Promise.all(
    [...new Set(["cpu", ...requestedBackends])].map(async (name) => {
      const { device, toolchain } = localOn ? await devices(name) : { device: false, toolchain: false };
      // A device elsewhere is there when somebody says so: the run names the backend, and its first job shows it.
      const backend: Backend = { name, device, remote: !device && cluster && (name === "cpu" || namedBackends.includes(name)) };
      return { backend, toolchain };
    }),
  );
  const where = ({ device, remote }: Backend): string => (device ? "local" : remote ? "remote" : "build-only");
  const usable = looked.filter(({ backend, toolchain }) => where(backend) !== "build-only" || (toolchain && allowBuildOnly)).map(({ backend }) => backend);
  const names = (list: readonly Backend[]) => list.map(({ name }) => name);
  const usableNames = names(usable);
  // Backends named in the arguments are part of the goal: work without one would look finished and is not.
  const absent = namedBackends.filter((name) => !usableNames.includes(name));
  if (absent.length > 0) return blocked(`requested backends are not usable here: ${absent.join(", ")} (no device, no toolchain and no cluster)`);
  const remote = names(usable.filter((one) => where(one) === "remote"));
  log(`target ${target}, ${deliver} into ${branch}, backends ${usable.map((b) => `${b.name} (${where(b)})`).join(", ")}, agents ${agents}, census rounds ${maxWaves === Infinity ? "unlimited" : `≤ ${maxWaves}`}`);
  if (areas.length) log(`areas ${areas.map(({ id, name }) => `${id}=${name}`).join("; ")}`);
  return { branch, usable, usableNames, where, runnable: names(usable.filter((one) => where(one) !== "build-only")), remote, remoteNote: remote.length > 0 ? ` REMOTE BACKENDS (molq jobs): ${remote.join(", ")}.` : "", law };
}
