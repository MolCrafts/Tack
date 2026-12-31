/** Before the first item, by program: the branch work merges into, and the backends the run can work with. */
import { onThisMachine, type Devices } from "./backends.js";
import type { Repository } from "./git.js";
import type { Journal } from "./journal.js";
import type { Settings } from "./settings.js";
import type { Backend } from "./types.js";

export type Ground = Exclude<Awaited<ReturnType<typeof setUp>>, { stopped: unknown }>;

/** Where the journal keeps the branch of the run: somebody may have checked out another one when it is carried on. */
const BRANCH = "target-branch";

export async function setUp({ settings, repository, journal, devices = onThisMachine, log }: { settings: Settings; repository: Repository; journal: Journal; devices?: Devices; log(message: string): void }) {
  const { target, targetBranch, agents, maxWaves, areas, requestedBackends, namedBackends, allowBuildOnly, deliver, remoteOn, localOn, compute } = settings;
  const blocked = (summary: string): { stopped: Record<string, unknown> } => ({ stopped: { status: "blocked", summary } });
  const cluster = remoteOn && compute.cluster !== "";
  if (!localOn && !cluster) return blocked("nothing may be computed on this host, and molq has no default cluster and the run names none");
  const kept = journal.answer(BRANCH)?.value as string | undefined;
  const branch = targetBranch || kept || (await repository.current?.()) || "the current branch";
  if (kept !== branch) journal.write({ e: "answer", key: BRANCH, value: branch });

  const looked = await Promise.all(
    [...new Set(["cpu", ...requestedBackends])].map(async (name): Promise<{ backend: Backend; toolchain: boolean }> => {
      const { device, toolchain } = localOn ? await devices(name) : { device: false, toolchain: false };
      // A device elsewhere is there when somebody says so: the run names the backend, and its first job shows it.
      return { backend: { name, device, remote: !device && cluster && (name === "cpu" || namedBackends.includes(name)) }, toolchain };
    }),
  );
  const where = ({ device, remote }: Backend): string => (device ? "local" : remote ? "remote" : "build-only");
  const usable = looked.filter(({ backend, toolchain }) => backend.device || backend.remote || (toolchain && allowBuildOnly)).map(({ backend }) => backend);
  const usableNames = usable.map(({ name }) => name);
  // Backends named in the arguments are part of the goal: work without one would look finished and is not.
  const absent = namedBackends.filter((name) => !usableNames.includes(name));
  if (absent.length > 0) return blocked(`requested backends are not usable here: ${absent.join(", ")} (no device, no toolchain and no cluster)`);
  const runnable = usable.filter((one) => where(one) !== "build-only").map(({ name }) => name);
  const remote = usable.filter((one) => where(one) === "remote").map(({ name }) => name);
  const remoteNote = remote.length > 0 ? ` REMOTE BACKENDS (molq jobs): ${remote.join(", ")}.` : "";
  log(`target ${target}, ${deliver} into ${branch}, backends ${usable.map((b) => `${b.name} (${where(b)})`).join(", ")}, agents ${agents}, census rounds ${maxWaves === Infinity ? "unlimited" : `≤ ${maxWaves}`}`);
  if (areas.length) log(`areas ${areas.map(({ id, name }) => `${id}=${name}`).join("; ")}`);
  return { branch, usable, usableNames, where, runnable, remote, remoteNote, law: settings.law };
}
