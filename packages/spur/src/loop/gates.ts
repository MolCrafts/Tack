/** The judgements that are the loop's own: pure, over what the agents answered. */
import type { Speed } from "../facts.js";
import type { Settings } from "./settings.js";
import { DECIDED, type Gate, type Item, type Problem, type Review, type Stage, type Steering } from "./types.js";

export type Gates = ReturnType<typeof gates>;

export const green = <T extends { status: string }>(answer: T | null | undefined): answer is T & { status: "green" } => answer?.status === "green";

const rowOf = ({ backends }: Review, name: string) => backends?.find(({ backend }) => backend === name);

/** A miss of the speed gate from this share of the needed speed on may be noise of the machine. */
const CLOSE = 0.8;

/** A path as the claims compare it: no leading "./", no glob tail, no trailing slash. */
const pathOf = (raw: string): string => raw.trim().replace(/^\.\/|\*.*$/g, "").replace(/\/+$/, "");

const unique = <T>(list: readonly T[]): T[] => [...new Set(list)];

export function gates({ forbidden, allowBuildOnly, sharedFiles, areas, gpuMinSpeedup, minSpeedup, requirePerf, oracleSpeedup }: Settings) {
  /** Whole words only: "gh" is not in "caught". */
  const edge = (char = "") => (/\w/.test(char) ? "\\b" : "");
  const banned = forbidden.map((command) => ({ command, as: new RegExp(edge(command[0]) + command.replace(/[^\w\s]/g, "\\$&") + edge(command.at(-1))) }));
  const usedForbidden = (commands: string): string | undefined => banned.find(({ as }) => as.test(commands))?.command;

  /** The backends besides the CPU: each has to build, and to run unless that is not possible here, which is said. */
  function accuracyVerdict(required: readonly string[], review: Review): Gate {
    const missing: string[] = [];
    const notes: string[] = [];
    for (const name of required.filter((one) => one !== "cpu")) {
      const row = rowOf(review, name);
      if (!row?.built) missing.push(`${name} did not build`);
      else if (!row.ran && allowBuildOnly) notes.push(`${name} build-only`);
      else if (!row.ran) missing.push(`${name} did not run`);
    }
    return { ok: missing.length === 0, note: [...missing, ...notes].join("; ") };
  }

  /** What is held against a branch that passed, for its lead to weigh: nobody drove it as a user would, or a git revert would not undo it. */
  function holdReason(item: Item, required: readonly string[], { evidence = [] }: Stage, review: Review): string | undefined {
    const ran = ["capability", "backend"].includes(item.kind) ? required.filter((name) => name === "cpu" || rowOf(review, name)?.ran) : [];
    const undriven = ran.filter((name) => !evidence.some((one) => one.backend === name && one.public && one.command && one.path));
    const irreversible = item.irreversible || review.irreversible;
    return [undriven.length > 0 && `nobody drove its public entry point on ${undriven.join(", ")}`, irreversible && `irreversible: ${irreversible}`].filter(Boolean).join("; ") || undefined;
  }

  /** Why nobody may take the branch as it is, or undefined. The problems shown and the speed are for its lead to weigh. */
  function reviewFault(required: readonly string[], review: Review): string | undefined {
    const others = accuracyVerdict(required, review);
    if (!others.ok) return others.note;
    const bad = usedForbidden(review.test_commands);
    if (bad !== undefined) return `the review ran a forbidden command: ${bad}`;
    if (!review.tests_ok) return `a test or a number is wrong: ${review.summary}`;
    return green(review) || proven(review.problems).shown.length > 0 ? undefined : `review: ${review.summary}`;
  }

  /** The problems of a review, and those of them that nobody showed. */
  const proven = (problems: readonly Problem[]) => ({ shown: problems.filter(({ evidence }) => evidence.trim()), unproven: problems.filter(({ evidence }) => !evidence.trim()) });

  /** The files an item edits, without the shared files everybody may add to. */
  const claimOf = (touches: readonly string[] = []): string[] => unique(touches.map(pathOf)).filter((path) => path !== "" && !sharedFiles.some((shared) => pathOf(shared) === path));

  /** The first path two claims both write (the same file, or a file under a claimed directory), or undefined. */
  const overlap = (mine: readonly string[], theirs: readonly string[]): string | undefined => mine.find((x) => theirs.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));

  /** Items with the same shared cause become one item that closes them all. */
  function groupByCause(items: readonly Item[]): Item[] {
    const out: Item[] = [];
    for (const item of items) {
      const same = item.shared_cause && !item.continue_branch && out.find((one) => one.shared_cause === item.shared_cause && !one.continue_branch);
      if (!same) out.push(item);
      else {
        same.closes = unique([...(same.closes ?? []), item.slug, ...(item.closes ?? [])]);
        same.backends = same.backends && item.backends && unique([...same.backends, ...item.backends]);
        same.acceptance = `${same.acceptance}; and ${item.slug}: ${item.acceptance}`;
        same.irreversible = [same.irreversible, item.irreversible].filter(Boolean).join("; ");
      }
    }
    return out;
  }

  /**
   * The same tasks, ordered so that taking them from the front keeps the areas level: next comes the first
   * task of the area that holds the fewest for its share, `held` ones and those already placed in front included.
   */
  function evenly<T extends { item: Item }>(tasks: readonly T[], held: Iterable<{ item: Item }>, shares: ReadonlyMap<string, number> = new Map()): T[] {
    if (areas.length === 0) return [...tasks];
    const count = new Map<string | undefined, number>(areas.map(({ id }) => [id, 0]));
    const has = ({ item: { area } }: T) => (count.get(area) ?? 0) / (shares.get(area ?? "") ?? 1);
    const add = ({ item: { area } }: { item: Item }) => count.has(area) && count.set(area, count.get(area)! + 1);
    for (const task of held) add(task);
    const left = [...tasks];
    return tasks.map(() => {
      const next = left.reduce((best, task) => (has(task) < has(best) ? task : best));
      left.splice(left.indexOf(next), 1);
      add(next);
      return next;
    });
  }

  /** The durable fix the chief proposed, as an ordinary item, once its finding has been seen twice. */
  function durableItem(fix: Steering["proposal"], sightings: Readonly<Record<string, number>>, done: readonly string[]): Item | undefined {
    if (fix === undefined || (sightings[fix.finding] ?? 0) < 2) return undefined;
    const slug = `fix-${fix.finding.toLowerCase().replace(/[^a-z0-9]+/g, "-")}`;
    if (done.includes(slug)) return undefined;
    return { slug, kind: "tooling", title: fix.title, rationale: `${fix.fix} against the recurring finding ${fix.finding}`, files: fix.files, backends: ["cpu"], acceptance: fix.acceptance, shared_cause: fix.finding };
  }

  /** Held to the oracle's speed: a new capability, and a new backend of one, whose CPU path everybody runs without that device. */
  const againstOracle = (item: Item): boolean => requirePerf && ["capability", "backend"].includes(item.kind);

  /** The speed gate: capability and backend work on every backend that ran at least its min_oracle_speedup faster than the oracle; perf work beats the target branch; a GPU that ran must not lose to CPU. */
  function speedVerdict(item: Item, required: readonly string[], review: Review): Gate {
    if (item.kind === "tooling") return { ok: true, note: "tooling, untimed" };
    const { t_oracle_s: oracle, oracle_threads: threads, no_oracle_time: incomparable } = review;
    const notes: string[] = [];
    const speeds: Speed[] = [];
    const needs: Record<string, number> = {};
    /** `speedup`: t_reference / t. */
    const measured = (backend: string, speedup: number, than: Speed["than"]) => {
      notes.push(`${backend} ${speedup >= 1 ? `${speedup.toFixed(2)}x faster` : `${(1 / speedup).toFixed(2)}x slower`} than ${than}`);
      speeds.push({ backend, ratio: Math.round(speedup * 100) / 100, than });
      return speedup;
    };
    /** `share`: how much of the needed speed the slowest reaches. */
    const verdict = (ok: boolean, note: string, share = 0): Gate => ({ ok, note, speeds, needs, ...(!ok && share >= CLOSE && { close: true }) });
    const untaken = (note: string): Gate => ({ ok: false, unfair: true, note });

    const cpu = rowOf(review, "cpu");
    const devices = required.filter((name) => name !== "cpu").flatMap((name) => rowOf(review, name) ?? []).filter(({ ran }) => ran);
    // Without the same number of threads on both sides their ratio says nothing.
    const unlike = cpu?.t_s && oracle && !(cpu.threads && cpu.threads === threads) ? `cpu ran on ${cpu.threads || "an unknown number of"} threads, the oracle on ${threads || "an unknown number"}: time both again on the same number` : undefined;
    const speedup = cpu?.t_s && oracle && !unlike ? measured("cpu", oracle / cpu.t_s, "oracle") : undefined;
    for (const { backend, t_s } of devices) {
      if (!t_s || !cpu?.t_s) continue;
      const gain = measured(backend, cpu.t_s / t_s, "cpu");
      if (gain < gpuMinSpeedup) return verdict(false, `${notes.join(", ")}: ${backend} below ${gpuMinSpeedup}x faster than cpu`, gain / gpuMinSpeedup);
    }
    if (item.kind === "perf") {
      const best = Math.max(...required.map((name) => rowOf(review, name)).flatMap((row) => (row?.t_s && row.t_before_s ? [row.t_before_s / row.t_s] : [])));
      if (best === -Infinity) return untaken("no before/after timing");
      return verdict(best >= minSpeedup, [...notes, `speedup ${best.toFixed(2)}x`].join(", "), best / minSpeedup);
    }
    if (!againstOracle(item)) return verdict(true, notes.join(", ") || "untimed (not gated)");
    if (unlike) return untaken(unlike);
    const blind = !cpu?.t_s ? "cpu" : devices.find(({ t_s }) => !t_s)?.backend;
    if (!oracle && incomparable) return verdict(!blind, `${[...notes, `not compared with the oracle: ${incomparable}`].join(", ")}${blind ? `: no ${blind} timing` : ""}`);
    if (!oracle || !speedup) return untaken("no CPU timing against the oracle");
    if (blind) return verdict(false, `${notes.join(", ")}: no ${blind} timing`);
    needs.cpu = oracleSpeedup("cpu");
    let share = speedup / needs.cpu;
    for (const { backend, t_s } of devices) {
      needs[backend] = oracleSpeedup(backend);
      share = Math.min(share, measured(backend, oracle / t_s!, "oracle") / needs[backend]);
    }
    return verdict(share >= 1, `${notes.join(", ")} (needs ${Object.entries(needs).map(([name, x]) => `${name} ${x}x`).join(", ")} faster than oracle)`, share);
  }

  /** An attempt ended as the last one did: in the same words, whatever was counted, measured or added since. */
  const sameReason = (last: string, now: string): boolean => {
    const bare = (why: string) => why.split(DECIDED)[0]!.replace(/ \(after [^)]*\)|[\d.:]+/g, "").trim();
    return bare(now) !== "" && bare(last).startsWith(bare(now));
  };

  return { usedForbidden, proven, accuracyVerdict, holdReason, reviewFault, claimOf, overlap, groupByCause, evenly, durableItem, againstOracle, speedVerdict, sameReason };
}
