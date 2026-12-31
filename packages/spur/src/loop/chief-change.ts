/** One experiment on Spur itself. The journal owns the experiment, Git owns
 * the exclusion and proof that a specific ref transaction committed. */
import { createHash, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { checkoutOf } from "../checkout.js";
import { effortsOf } from "../core/effort.js";
import { firstLine } from "./calls.js";
import { claim, matches, withCandidate } from "./chief-git.js";
import { repository } from "./git.js";
import { journalPath, parse } from "./journal.js";
import type { Run } from "./run.js";
import { ADVISED, ENOUGH, improved, MEASURES, type Measured } from "./tuning.js";
import type { Steering } from "./types.js";

type Request = NonNullable<Steering["change"]>;
type Runtime = NonNullable<Run["deps"]["runtime"]>;
type Event = "begun" | "candidate" | "checked" | "approved" | "intent" | "landed" | "active" | "sample" | "kept" | "reverse" | "reverting" | "refused" | "reverse_failed" | "reversed";

export interface Change {
  id: string;
  seq: number;
  event: Event;
  key: string;
  checkout: string;
  branch: string;
  check: string;
  project: string;
  request: Request;
  conditions: string;
  before: Measured;
  after?: Measured;
  runtime: Runtime;
  observedUnder?: Runtime;
  original: string;
  /** The first approved revision. Never replaced by a reversal candidate. */
  change?: string;
  base: string;
  sha?: string;
  undo: boolean;
  landedAt?: number;
  detail?: string;
}

const terminal = (event: Event) => event === "kept" || event === "refused" || event === "reversed";
const protectedRules =
  "Preserve all acceptance and correctness criteria, what counts as a problem, tolerances, tests, gates, permissions, sandbox, approvals and budgets. " +
  "Wrong results count even for inputs nobody was seen to use. Never merge the target into a conflicting branch before repair and checks. Keep Spur project independent.";

const editSchema = { type: "object", required: ["sha"], properties: { sha: { type: "string", description: "Full commit id, or empty if unable" } } };
const reviewSchema = {
  type: "object", required: ["sha", "correct", "preserved", "why"],
  properties: { sha: { type: "string" }, correct: { type: "boolean" }, preserved: { type: "boolean" }, why: { type: "string" } },
};

function describe(one: Change) {
  const { request, before, after } = one;
  return `Spur change ${one.id} ${one.event} ${one.sha ?? ""}: ${request.reason}. Expected ${request.effect}. ${request.step} ${request.measure} before ${before.value} (n=${before.n})` +
    (after ? `, after ${after.value} (n=${after.n})` : "") + (one.detail ? `. ${one.detail}` : "");
}

export function chiefChange(run: Run) {
  const { settings, state, journal, signal, tuning, calls, places, chiefTalk, deps, log } = run;
  const target = settings.chiefChange;
  if (!target) return undefined;
  const { checkout, branch, key, common } = target;
  if (!journal.path || !deps.cwd || !deps.runtime) throw new Error("chief_change requires a persistent journal, project checkout and runtime");
  const runtime = deps.runtime;
  const project = checkoutOf(deps.cwd).common;
  if (project === common && (branch === run.branch || branch.startsWith(settings.branchPrefix))) throw new Error("chief_change collides with the project branch or prefix");
  const home = realpathSync(dirname(journal.path));
  const pin = join(home, ".chief-" + key);
  const name = basename(journal.path, ".jsonl");
  const check = createHash("sha256").update(target.check).digest("hex");
  const repo = repository(checkout);
  // Hash once per run. Use effective defaults and actual bootstrap placement.
  // Object insertion order in an args file does not change the workload.
  const workload = createHash("sha256").update(JSON.stringify({
    project, branch: run.branch, target: settings.target, goal: settings.goal, oracle: settings.oracle, mode: settings.mode,
    constraints: settings.workload, forbidden: settings.forbidden, shared: settings.sharedFiles,
    tooling: settings.tooling, newItems: settings.newItems, split: settings.splitAfter, audit: settings.auditSample,
    named: settings.namedBackends, requested: settings.requestedBackends,
    usable: run.usable.map((b) => [b.name, run.where(b), b.build, b.test, settings.oracleSpeedup(b.name)]),
    remote: settings.remoteOn, local: settings.localOn, compute: settings.compute, clusters: settings.clusters,
    agents: settings.agents, maxAgents: settings.maxAgents, ahead: settings.ahead, cpuFirst: settings.cpuFirst, buildOnly: settings.allowBuildOnly,
    speedBeside: settings.speedBeside, requirePerf: settings.requirePerf, minSpeedup: settings.minSpeedup, gpuMinSpeedup: settings.gpuMinSpeedup,
    optimize: settings.optimizeRounds, maxOptimize: settings.maxOptimizeRounds, gain: settings.minRoundGain,
    attempts: settings.maxItemAttempts, review: settings.reviewOn, verifiers: settings.verifiers,
    delivery: settings.deliver, merge: settings.merge, batch: settings.mergeBatch, effort: effortsOf(settings),
  }, (_, value) => value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value)).digest("hex");
  let owner: Awaited<ReturnType<typeof claim>> | undefined;
  let current: Change | undefined;
  let pinned = false;
  let working = false;
  let tried = false;
  let active = false;
  let unavailable: string | undefined;
  let prior: Measured | undefined;
  let seen = -1;
  let initialized: Promise<void> | undefined;

  function tell(text: string) {
    log(text);
    state.decided.push(text);
  }

  function record(one: Change) {
    journal.write({ e: "chief_change", change: one });
    if (!pinned) {
      journal.pin(pin);
      pinned = true;
    }
    current = one;
    if (!["candidate", "checked", "approved", "intent"].includes(one.event)) tell(describe(one));
    return one;
  }

  const next = (event: Event, patch: Partial<Change> = {}) =>
    record({ ...current!, detail: undefined, ...patch, seq: current!.seq + 1, event });

  function cohort(request: Request) {
    const result = tuning.cohort(request);
    if (!result) return undefined;
    const conditions = JSON.stringify([project, run.branch, settings.target, "codex", workload, settings.fields, result.conditions]);
    return { conditions, before: result.sample };
  }

  const ready = () => {
    signal.throwIfAborted();
    if (state.paused || state.halt || state.draining || state.stopPolicy || state.broken) throw new Error("run is stopping or paused");
  };
  const spare = () => places.size > 1 && places.free > 0 && run.affordable();

  async function start() {
    owner = await claim(target!, home, signal);
    const previous = owner.previous;
    const path = existsSync(pin) ? pin : previous?.last && journalPath(home, previous.last);
    if (!path || !existsSync(path)) {
      if (previous?.landed) throw new Error("missing journal for the landed chief change");
      return;
    }
    // The pin names the latest writer. Its inherited history is a prefix,
    // never another set of samples. No scan of every project on this host.
    const history = parse(readFileSync(path, "utf8"));
    const entry = history.findLast((e) => e.e === "chief_change" && e.change.key === key);
    if (entry?.e !== "chief_change") throw new Error("cannot recover the chief journal");
    current = entry.change;
    if (terminal(current.event)) {
      // Interrupted cleanup. The pin may be the only link left to this
      // outcome, so publish it in a retained journal before unpinning.
      if (path === pin) next(current.event, { detail: current.detail });
      return;
    }
    if (current.checkout !== checkout || current.project !== project || current.check !== check) throw new Error("pending change belongs to another checkout, project or check");
    const head = await repo.head(branch);
    if (!head) throw new Error("missing target branch");
    if (previous?.landed && previous.trial !== current.id) throw new Error("chief receipt belongs to another trial");
    if (current.event === "intent" && current.sha && previous?.landed === current.sha) {
      next("landed", { landedAt: Date.parse(entry.at), detail: "recovered committed ref transaction" });
    } else if (["begun", "candidate", "checked", "approved", "intent", "reverting"].includes(current.event)) {
      next(current.undo ? "reverse_failed" : "refused", { detail: "interrupted before landing" });
      return;
    }
    if (!current.change || previous?.landed !== (current.undo && current.event === "landed" ? current.sha : current.change)) throw new Error("missing chief ownership receipt");
    if (current.runtime.process === runtime.process || !current.landedAt || runtime.started <= current.landedAt) return;
    const inverse = current.undo && current.event === "landed";
    if (!(await matches(target!, head, runtime.revision, signal, inverse ? current.sha : current.change))) return;
    if (inverse) {
      next("reversed", { observedUnder: runtime });
      tried = true;
      return;
    }
    prior = current.after;
    active = true;
    if (current.event === "landed") next("active", { observedUnder: runtime, detail: `running ${runtime.revision}` });
    else next(current.event, { observedUnder: runtime, detail: `continued under ${runtime.revision}` });
  }

  async function attempt(request: Request, undo: boolean, baseline?: ReturnType<typeof cohort>) {
    ready();
    const base = await repo.head(branch);
    if (!base || !(await matches(target!, base, runtime.revision, signal, undo ? current?.change : undefined))) throw new Error("cannot match the loaded build to the target");
    if (undo) {
      if (!current?.change || owner?.previous?.landed !== current.change) throw new Error("no ownership receipt for reversal");
      next("reverting", { undo, base, sha: undefined });
    } else {
      if (!baseline || cohort(request)?.conditions !== baseline.conditions) throw new Error("settings changed");
      record({ id: randomUUID(), seq: 1, key, checkout, branch, check, project, event: "begun", request, ...baseline, runtime, original: base, base, undo });
    }
    const trial = current!;
    await withCandidate(target!, base, signal, async (tree) => {
      const { cwd } = tree;
      ready();
      let sha: string;
      if (undo) {
        sha = await tree.undo(trial.change!);
      } else {
        const prompt = `CHIEF OF STAFF, this separate turn alone authorizes you to implement one measured Spur change yourself. ${describe(trial)}. ` +
          `Work only in ${cwd}, branch ${tree.branch} from ${base}. Read AGENTS.md there. Edit packages/spur/src TypeScript, add a meaningful failing-before regression in tests/unit/spur*.test.ts, and update docs/guide/spur.md if needed. ` +
          "Make exactly one commit as the configured Git user with all hooks. No other worktree, ref change, delegation, job, remote operation, push, live build or restart. Tack checks and lands it. " + protectedRules;
        state.chiefEditing = true;
        try {
          const answer = await chiefTalk.within((conversation) => {
            // A twentieth steering turn rotates only at the next look.
            const agent = conversation ?? journal.lastWorker("chief-");
            ready();
            if (!spare() || run.busy.chief) throw new Error("no spare chief turn");
            return calls.serve<{ sha: string }>(prompt, { label: `change-${trial.id}`, phase: "Implement", schema: editSchema, cwd, worktree: true, ...(agent && { resume: { ...agent, say: prompt } }) });
          });
          if (!answer || typeof answer.sha !== "string") throw new Error("chief gave no commit");
          sha = answer.sha;
        } finally {
          state.chiefEditing = false;
        }
      }
      ready();
      await tree.verify(sha);
      next("candidate", { sha, change: undo ? trial.change : sha });
      ready();
      const result = await tree.check();
      if (!result.ok) throw new Error("check failed: " + result.output.slice(-500));
      await tree.verify(sha);
      next("checked");
      ready();
      if (!spare()) throw new Error("no spare reviewer place or budget");
      const review = await calls.serve<{ sha: string; correct: boolean; preserved: boolean; why: string }>(
        `Independently inspect git diff ${base} ${sha} in ${cwd}. Answer for exactly ${sha}. Read only. Decide only (1) correctness: ` +
          (undo ? `is this exactly the safe inverse of ${trial.change}?` : `does this do what it claims with a meaningful failing-before regression? ${describe(trial)}`) +
          " (2) whether every protected rule is preserved. " + protectedRules,
        { label: `inspect-${trial.id}`, phase: "Review", by: "rein", readOnly: true, cwd, schema: reviewSchema },
      );
      if (review?.sha !== sha || review.correct !== true || review.preserved !== true || typeof review.why !== "string" || !review.why.trim() || Object.keys(review).length !== 4)
        throw new Error(`Rein did not approve: ${review?.why ?? "missing verdict"}`);
      next("approved", { detail: review.why });
      await tree.verify(sha);
      ready();
      if (cohort(request)?.conditions !== trial.conditions) throw new Error("settings changed");
      next("intent", { runtime });
      await owner!.land(trial.id, base, sha, tree.branch, ready);
      next("landed", { landedAt: Date.now() });
      active = false;
    });
  }

  function launch(work: () => Promise<void>, initializing = false) {
    working = true;
    const task = work().catch((error: unknown) => {
      const detail = firstLine(error);
      if (initializing || current?.event === "intent") unavailable = detail;
      if (!initializing && current && ["begun", "candidate", "checked", "approved", "reverting"].includes(current.event))
        next(current.undo ? "reverse_failed" : "refused", { detail });
      else tell(`Spur change: ${detail}`);
    }).finally(() => { working = false; });
    run.spawn(task);
    return task;
  }

  function propose(request: Request) {
    if (working || unavailable || tried || !owner || (current && !terminal(current.event))) return tell("Spur change deferred: another trial or unavailable branch");
    if (!ADVISED.includes(request.step) || !MEASURES.includes(request.measure) || typeof request.reason !== "string" || !request.reason.trim() ||
        typeof request.effect !== "string" || !request.effect.trim() || (request.area && !settings.fields.some(({ id }) => id === request.area)) ||
        Object.keys(request).some((k) => !["reason", "effect", "step", "area", "measure"].includes(k))) return tell("Invalid Spur change");
    if (!spare()) return tell("Spur change deferred: no spare place or budget");
    const normalized = { ...request, area: request.area || undefined };
    const baseline = cohort(normalized);
    if (!baseline || baseline.before.n < ENOUGH[request.measure] || baseline.before.value <= 0) return tell("Spur change deferred: too few comparable observations or advice on trial");
    tried = true;
    launch(() => attempt(normalized, false, baseline));
  }

  /** Called after dispatch, so project work gets first choice of places. */
  function observe() {
    if (working || !active || !current || unavailable || tried || state.paused || state.draining || state.halt || state.broken || state.stopPolicy || signal.aborted) return;
    const { request, before } = current;
    if (current.event !== "reverse" && current.event !== "reverse_failed") {
      if (seen === journal.written().length) return;
      seen = journal.written().length;
      const sample = cohort(request);
      if (!sample || sample.conditions !== current.conditions || !sample.before.n) return;
      const { n, value } = sample.before;
      const count = n + (prior?.n ?? 0);
      const after = { n: count, value: (n * value + (prior?.n ?? 0) * (prior?.value ?? 0)) / count };
      if (count < ENOUGH[request.measure]) {
        if (current.after?.n !== count) next("sample", { after });
        return;
      }
      if (improved(before, after)) {
        next("kept", { after });
        tried = true;
        active = false;
        return;
      }
      next("reverse", { after, undo: true });
    }
    if (spare() && cohort(request)?.conditions === current.conditions) {
      tried = true;
      launch(() => attempt(request, true));
    }
  }

  return {
    start: () => { initialized = launch(start, true); },
    initialized: () => initialized,
    propose, observe,
    status: () => (current ? describe(current) : "no prior change") + (unavailable ? ` (unavailable: ${unavailable})` : ""),
    async close() {
      if (!owner) return;
      // After a crash either the pin or the receipt must still identify
      // the terminal record. Never unlink anything after giving up the lock.
      try {
        if (pinned && current && terminal(current.event)) {
          await owner.resolve(name);
          rmSync(pin);
        }
      } finally {
        await owner.release(pinned ? name : undefined);
      }
    },
  };
}
