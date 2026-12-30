/** The judgements that are the loop's own: pure, over what the agents answered. */
import type { Speed } from "../facts.js";
import type { Settings } from "./settings.js";
import { type BackendResult, DECIDED, type Evidence, type Gate, type Item, type Optimize, type Problem, type Retro, type Simplify, type Verify } from "./types.js";

export type Gates = ReturnType<typeof gates>;

export const green = <T extends { status: string }>(r: T | null | undefined): r is T => r !== null && r !== undefined && r.status === "green";
export const byName = (list: readonly BackendResult[] | undefined, name: string): BackendResult | undefined => (list ?? []).find((b) => b.backend === name);

/** A miss of the speed gate from this share of the needed speed on may be noise of the machine. */
const CLOSE = 0.8;

export function gates({ forbidden, allowBuildOnly, sharedFiles, areas, gpuMinSpeedup, minSpeedup, requirePerf, oracleSpeedup, minRoundGain }: Settings) {
  /** Whole words only: "gh" is not in "caught". */
  const usedForbidden = (commands: string | undefined): string | undefined =>
    forbidden.find((needle) => {
      const text = String(commands ?? "");
      const word = (at: number) => /\w/.test(text.charAt(at));
      for (let at = text.indexOf(needle); needle !== "" && at !== -1; at = text.indexOf(needle, at + 1)) if (!(word(at - 1) && word(at)) && !(word(at + needle.length - 1) && word(at + needle.length))) return true;
      return false;
    });

  /** Every required backend built, accuracy held wherever it ran, and build-only backends allowed. */
  function accuracyVerdict(required: readonly string[], v: Verify): Gate {
    const missing: string[] = [];
    const notes: string[] = [];
    for (const name of required) {
      const r = byName(v.backends, name);
      if (r === undefined || r.built !== true) {
        missing.push(`${name} did not build`);
        continue;
      }
      if (r.ran !== true) {
        if (name === "cpu" || !allowBuildOnly) missing.push(`${name} did not run`);
        else notes.push(`${name} build-only`);
        continue;
      }
      if (r.tests_ok !== true) missing.push(`${name} tests failed`);
      else if (r.accuracy_ok !== true) missing.push(`${name} off by ${r.max_error ?? "?"}`);
    }
    return { ok: missing.length === 0, note: [...missing, ...notes].join("; ") };
  }

  /** Evidence that a user could reach the result: a captured drive of the public entry point on every backend that ran, and a check that fails on broken code. */
  function evidenceVerdict(required: readonly string[], v: Verify, evidence: readonly Evidence[] | undefined): Gate {
    const missing = required
      .filter((name) => byName(v.backends, name)?.ran === true)
      .filter((name) => !(evidence ?? []).some((e) => e.backend === name && e.public === true && e.entry_point && e.command && e.state && e.path))
      .map((name) => `no public entry point evidence on ${name}`);
    if (v.negative_control?.failed !== true) missing.push("no negative control");
    return { ok: missing.length === 0, note: missing.join("; ") };
  }

  /** Why a green item may not be merged unattended, or undefined: it must be both verifiable and recoverable. */
  function holdReason(item: Item, v: Verify, evidence: Gate): string | undefined {
    const irreversible = item.irreversible || v.irreversible;
    return [evidence.ok ? "" : evidence.note, irreversible ? `irreversible: ${irreversible}` : ""].filter(Boolean).join("; ") || undefined;
  }

  /** Called red for its words alone: every test passed and every number held. The words are corrected as problems of their own; nothing measured is outdated by them. */
  function onlyWords(required: readonly string[], v: Verify): boolean {
    const { open, unproven } = blocking(v.problems);
    return open.length > 0 && unproven.length === 0 && open.every(({ kind }) => kind === "docs") && accuracyVerdict(required, v).ok;
  }

  /** Why a verification must be repaired, or undefined. Speed is not a reason. */
  function verifyFault(required: readonly string[], v: Verify | null, wordsCount = true): string | undefined {
    if (v === null) return "verify: failed";
    if (v.status !== "green" && !(v.status === "red" && wordsCount && onlyWords(required, v))) return `verify: ${v.summary}`;
    if (v.gates_weakened) return `weakened a gate: ${v.gates_weakened}`;
    const acc = accuracyVerdict(required, v);
    if (!acc.ok) return `accuracy: ${acc.note}`;
    const bad = usedForbidden(v.test_commands);
    return bad === undefined ? undefined : `verify ran a forbidden command: ${bad}`;
  }

  /** What a review found, sorted: what holds the branch up, what the target branch has too, and what nobody showed. */
  function blocking(problems: readonly Problem[] = []): { open: Problem[]; elsewhere: Problem[]; unproven: Problem[] } {
    const shown = problems.filter((problem) => problem.evidence?.trim());
    return { open: shown.filter((problem) => !problem.pre_existing), elsewhere: shown.filter((problem) => problem.pre_existing), unproven: problems.filter((problem) => !problem.evidence?.trim()) };
  }

  /** A path as the claims compare it: repository-relative, no glob tail, no trailing slash. */
  const pathOf = (raw: string): string => String(raw).trim().replace(/^\.\//, "").replace(/\*.*$/, "").replace(/\/+$/, "");

  /** The files of a plan, or the functions in them (path#name), without those of the shared files everybody may add to. */
  const claimOf = (touches: readonly string[] | undefined): string[] => [...new Set((touches ?? []).map(pathOf))].filter((path) => path !== "" && !sharedFiles.some((shared) => pathOf(shared) === path.split("#")[0]));

  /** The first path two claims both write (the same file, or a file under a claimed directory), or undefined. */
  const overlap = (mine: readonly string[], theirs: readonly string[]): string | undefined => mine.find((x) => theirs.some((y) => x === y || x.startsWith(`${y}/`) || y.startsWith(`${x}/`)));

  /** Items with the same shared cause become one item that closes them all. */
  function groupByCause(items: readonly Item[]): Item[] {
    const out: Item[] = [];
    for (const item of items) {
      const same = item.shared_cause ? out.find((o) => o.shared_cause === item.shared_cause && !o.continue_branch && !item.continue_branch) : undefined;
      if (same === undefined) out.push(item);
      else {
        same.closes = [...new Set([...(same.closes ?? []), item.slug, ...(item.closes ?? [])])];
        same.backends = same.backends && item.backends ? [...new Set([...same.backends, ...item.backends])] : undefined;
        same.acceptance = `${same.acceptance}; and ${item.slug}: ${item.acceptance}`;
        same.rounds = Math.max(same.rounds ?? 2, item.rounds ?? 2);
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
    const count = new Map(areas.map(({ id }) => [id, 0]));
    const add = ({ item: { area } }: { item: Item }) => {
      if (area !== undefined && count.has(area)) count.set(area, count.get(area)! + 1);
    };
    const has = ({ item: { area } }: { item: Item }) => (area === undefined ? 0 : (count.get(area) ?? 0) / (shares.get(area) ?? 1));
    for (const task of held) add(task);
    const left = [...tasks];
    const out: T[] = [];
    while (left.length > 0) {
      const next = left.reduce((best, task) => (has(task) < has(best) ? task : best));
      left.splice(left.indexOf(next), 1);
      add(next);
      out.push(next);
    }
    return out;
  }

  /** The durable fix a retro proposed, as an ordinary item, once its finding has been seen twice. */
  function durableItem(retro: Retro | null, sightings: Readonly<Record<string, number>>, done: readonly string[]): Item | undefined {
    const fix = retro?.proposal;
    if (!fix || !["tool", "check"].includes(fix.fix) || (sightings[fix.finding] ?? 0) < 2) return undefined;
    const slug = `fix-${String(fix.finding)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")}`;
    if (done.includes(slug)) return undefined;
    return { slug, kind: "tooling", title: fix.title, rationale: `${fix.fix} against the recurring finding ${fix.finding}`, files: fix.files ?? "", backends: ["cpu"], acceptance: fix.acceptance, shared_cause: fix.finding, closes: [] };
  }

  /** "2.00x faster than X" or "4.00x slower than X" from a speedup (t_reference / t). */
  const pace = (speedup: number, than: string): string => (speedup >= 1 ? `${speedup.toFixed(2)}x faster than ${than}` : `${(1 / speedup).toFixed(2)}x slower than ${than}`);

  /** Verify's report with the timings taken after the last change. CPU and oracle go together: only a pair of one session compares. */
  function finalTimings(verify: Verify, last: Pick<Simplify, "backends" | "t_oracle_s" | "oracle_threads"> & { no_oracle_time?: string } | null): Verify {
    const paired = Boolean(last?.t_oracle_s && byName(last.backends, "cpu")?.t_s);
    const backends = verify.backends.map((b) => {
      const { t_s, threads, t_before_s } = byName(last?.backends, b.backend) ?? {};
      return t_s && (b.backend !== "cpu" || paired) ? { ...b, t_s, threads, ...(t_before_s && { t_before_s }) } : b;
    });
    return { ...verify, backends, ...(paired && { t_oracle_s: last!.t_oracle_s, oracle_threads: last!.oracle_threads }), ...(last?.no_oracle_time && { no_oracle_time: last.no_oracle_time }) };
  }

  /** The CPU path and the oracle were not shown to have run on the same number of threads: their ratio says nothing. */
  const unlike = (v: Pick<Simplify, "backends" | "t_oracle_s" | "oracle_threads">): string | undefined => {
    const cpu = byName(v.backends, "cpu");
    if (!cpu?.t_s || !v.t_oracle_s || (cpu.threads && cpu.threads === v.oracle_threads)) return undefined;
    return `cpu ran on ${cpu.threads || "an unknown number of"} threads, the oracle on ${v.oracle_threads || "an unknown number"}: time both again on the same number`;
  };

  /** Held to the oracle's speed: a new capability, and a new backend of one, whose CPU path everybody runs without that device. */
  const againstOracle = (item: Item): boolean => requirePerf && (item.kind === "capability" || item.kind === "backend");

  /** The speed gate: capability and backend work on every backend that ran at least its min_oracle_speedup faster than the oracle; perf work beats the target branch; a GPU that ran must not lose to CPU. */
  function speedVerdict(item: Item, required: readonly string[], v: Verify): Gate {
    if (item.kind === "tooling") return { ok: true, note: "tooling, untimed" };
    if (v.perf_exempt === true) return { ok: true, note: `perf exempt: ${v.perf_exempt_reason ?? "no reason given"}` };
    const notes: string[] = [];
    const speeds: Speed[] = [];
    const needs: Record<string, number> = {};
    const measured = (backend: string, ratio: number, than: Speed["than"]) => {
      notes.push(`${backend} ${pace(ratio, than)}`);
      speeds.push({ backend, ratio: Math.round(ratio * 100) / 100, than });
    };
    const verdict = (ok: boolean, note: string, short = 0): Gate => ({ ok, note, speeds, needs, ...(!ok && short >= CLOSE && { close: true }) });
    const cpu = byName(v.backends, "cpu");
    const unfair = unlike(v);
    const speedup = unfair === undefined && cpu?.t_s && v.t_oracle_s ? v.t_oracle_s / cpu.t_s : undefined;
    if (speedup !== undefined) measured("cpu", speedup, "oracle");
    for (const name of required.filter((n) => n !== "cpu")) {
      const r = byName(v.backends, name);
      if (r?.ran !== true || !r.t_s || !cpu?.t_s) continue;
      const gain = cpu.t_s / r.t_s;
      measured(name, gain, "cpu");
      if (gain < gpuMinSpeedup) return verdict(false, `${notes.join(", ")}: ${name} below ${gpuMinSpeedup}x faster than cpu`, gain / gpuMinSpeedup);
    }
    if (item.kind === "perf") {
      const gains = required.map((name) => byName(v.backends, name)).flatMap((r) => (r?.ran && r.t_s && r.t_before_s ? [r.t_before_s / r.t_s] : []));
      if (gains.length === 0) return { ok: false, note: "no before/after timing" };
      const best = Math.max(...gains);
      notes.push(`speedup ${best.toFixed(2)}x`);
      return verdict(best >= minSpeedup, notes.join(", "), best / minSpeedup);
    }
    if (!againstOracle(item)) return verdict(true, notes.join(", ") || "untimed (not gated)");
    if (unfair !== undefined) return { ok: false, unfair: true, note: unfair };
    if (speedup === undefined && v.no_oracle_time && !v.t_oracle_s) {
      const blind = required.find((name) => (name === "cpu" || byName(v.backends, name)?.ran === true) && !byName(v.backends, name)?.t_s);
      return verdict(blind === undefined, `${[...notes, `not compared with the oracle: ${v.no_oracle_time}`].join(", ")}${blind === undefined ? "" : `: no ${blind} timing`}`);
    }
    if (speedup === undefined) return { ok: false, note: "no CPU timing against the oracle" };
    const tOracle = v.t_oracle_s!;
    needs.cpu = oracleSpeedup("cpu");
    // The share of the needed speed that the slowest backend reaches.
    let share = speedup / needs.cpu;
    for (const name of required.filter((n) => n !== "cpu")) {
      const r = byName(v.backends, name);
      if (r?.ran !== true) continue;
      if (!r.t_s) return verdict(false, `${notes.join(", ")}: no ${name} timing`);
      measured(name, tOracle / r.t_s, "oracle");
      needs[name] = oracleSpeedup(name);
      share = Math.min(share, tOracle / r.t_s / needs[name]);
    }
    return verdict(
      share >= 1,
      `${notes.join(", ")} (needs ${Object.entries(needs)
        .map(([name, x]) => `${name} ${x}x`)
        .join(", ")} faster than oracle)`,
      share,
    );
  }

  /** An attempt ended as the last one did: in the same words, whatever was counted, measured or added since. */
  const sameReason = (last: string, now: string): boolean => {
    const bare = (why: string) => why.split(DECIDED)[0]!.replace(/ \(after [^)]*\)/g, "").replace(/[\d.:]+/g, "").trim();
    return bare(now) !== "" && bare(last).startsWith(bare(now));
  };

  /** One optimize round counts when it committed, stayed exact and won at least min_round_gain. */
  function roundKept(o: Optimize | null): { keep: boolean; revert: boolean; note: string } {
    if (!green(o) || o.committed !== true) return { keep: false, revert: o?.committed === true, note: o?.summary ?? "failed" };
    if (o.accuracy_ok !== true) return { keep: false, revert: true, note: "accuracy lost" };
    if (!o.t_before_s || !o.t_after_s) return { keep: false, revert: true, note: "untimed" };
    const gain = o.t_before_s / o.t_after_s;
    return gain >= minRoundGain ? { keep: true, revert: false, note: `${gain.toFixed(2)}x on ${o.backend ?? "?"}` } : { keep: false, revert: true, note: `only ${gain.toFixed(2)}x` };
  }

  return { usedForbidden, blocking, accuracyVerdict, evidenceVerdict, holdReason, verifyFault, claimOf, overlap, groupByCause, evenly, durableItem, pace, finalTimings, againstOracle, unlike, speedVerdict, sameReason, roundKept };
}
