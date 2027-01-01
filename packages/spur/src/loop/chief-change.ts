/**
 * One experiment on Spur itself: a change of the chief, measured before, checked, approved by Rein, landed as one local
 * commit, measured again after a restart, and kept or taken back. The journal holds the experiment; git holds who owns the
 * branch and the proof that a transaction was committed (./chief-git.ts).
 */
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
import { type Answer, edited, inspected } from "./schemas.js";
import type { Settings } from "./settings.js";
import { ENOUGH, improved, type Measured } from "./tuning.js";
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

const terminal = ({ event }: Change) => ["kept", "refused", "reversed"].includes(event);
/** On its way to a commit: cut off here, nothing has landed. */
const underway = ({ event }: Change) => ["begun", "candidate", "checked", "approved", "reverting"].includes(event);
const protectedRules =
  "Preserve all acceptance and correctness criteria, what counts as a problem, tolerances, tests, gates, permissions, sandbox, approvals and budgets. " +
  "Wrong results count even for inputs nobody was seen to use. Never merge the target into a conflicting branch before repair and checks. Keep Spur project independent.";

/** The settings under which two runs can be compared, beside those of ./tuning.ts. */
const COMPARED = [
  "target", "goal", "oracle", "mode", "workload", "forbidden", "sharedFiles", "tooling", "newItems", "splitAfter", "splitBefore", "auditSample", "namedBackends", "requestedBackends",
  "remoteOn", "localOn", "compute", "clusters", "agents", "maxAgents", "ahead", "cpuFirst", "allowBuildOnly", "requirePerf", "minSpeedup", "gpuMinSpeedup",
  "maxItemAttempts", "deliver", "merge", "mergeBatch",
] as const satisfies readonly (keyof Settings)[];
/** The order of the keys in an args file makes no difference. */
const sorted = (_: string, value: unknown) => (value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value);
const sha256 = (text: string) => createHash("sha256").update(text).digest("hex");

const describe = ({ id, event, sha = "", request, before, after, detail }: Change) =>
  `Spur change ${id} ${event} ${sha}: ${request.reason}. Expected ${request.effect}. ${request.step} ${request.measure} before ${before.value} (n=${before.n})` +
  (after ? `, after ${after.value} (n=${after.n})` : "") + (detail ? `. ${detail}` : "");

export function chiefChange(run: Run) {
  const { settings, state, journal, signal, tuning, calls, places, chiefTalk, deps, log } = run;
  const target = settings.chiefChange;
  if (!target) return undefined;
  const { checkout, branch, key, common } = target;
  if (!journal.path || !deps.cwd || !deps.runtime) throw new Error("chief_change requires a persistent journal, project checkout and runtime");
  const { runtime } = deps;
  const project = checkoutOf(deps.cwd).common;
  if (project === common && (branch === run.branch || branch.startsWith(settings.branchPrefix))) throw new Error("chief_change collides with the project branch or prefix");
  const home = realpathSync(dirname(journal.path));
  const pin = join(home, `.chief-${key}`);
  const name = basename(journal.path, ".jsonl");
  const check = sha256(target.check);
  const repo = repository(checkout);
  const workload = sha256(JSON.stringify([COMPARED.map((one) => settings[one]), run.usable.map((one) => [one.name, run.where(one), settings.oracleSpeedup(one.name)]), effortsOf(settings)], sorted));
  let owner: Awaited<ReturnType<typeof claim>> | undefined;
  let current: Change | undefined;
  let pinned = false;
  /** One piece of work at a time, and one proposal or reversal in a run. */
  let working = false;
  let tried = false;
  /** The change runs in this process, so that its agents are measured. */
  let active = false;
  let unavailable: string | undefined;
  /** What the parts of the run before this one measured. */
  let prior: Measured = { n: 0, value: 0 };
  let seen = -1;
  let initialized: Promise<void> | undefined;

  function tell(text: string) {
    log(text);
    state.decided.push(text);
  }

  function record(one: Change) {
    journal.write({ e: "chief_change", change: one });
    if (!pinned) journal.pin(pin);
    pinned = true;
    current = one;
    if (!["candidate", "checked", "approved", "intent"].includes(one.event)) tell(describe(one));
  }

  const next = (event: Event, patch: Partial<Change> = {}) => record({ ...current!, detail: undefined, ...patch, seq: current!.seq + 1, event });

  function cohort(request: Request) {
    const found = tuning.cohort(request);
    return found && { before: found.sample, conditions: JSON.stringify([project, run.branch, settings.target, "codex", workload, settings.fields, found.conditions]) };
  }

  const stopping = () => state.paused || state.halt || state.draining || state.stopPolicy || state.broken;
  const ready = () => {
    signal.throwIfAborted();
    if (stopping()) throw new Error("run is stopping or paused");
  };
  const spare = () => places.size > 1 && places.free > 0 && run.affordable();

  async function start() {
    owner = await claim(target!, home, signal);
    const { previous } = owner;
    // The pin names the latest writer, whose journal has all that came before it.
    const path = existsSync(pin) ? pin : previous?.last && journalPath(home, previous.last);
    if (!path || !existsSync(path)) {
      if (previous?.landed) throw new Error("missing journal for the landed chief change");
      return;
    }
    const entry = parse(readFileSync(path, "utf8")).findLast((one) => one.e === "chief_change" && one.change.key === key);
    if (entry?.e !== "chief_change") throw new Error("cannot recover the chief journal");
    current = entry.change;
    if (terminal(current)) {
      // Its clean-up was cut off. The pin may be the only link left to this outcome: it goes into a journal that stays first.
      if (path === pin) next(current.event, { detail: current.detail });
      return;
    }
    if (current.checkout !== checkout || current.project !== project || current.check !== check) throw new Error("pending change belongs to another checkout, project or check");
    const head = await repo.head(branch);
    if (!head) throw new Error("missing target branch");
    if (previous?.landed && previous.trial !== current.id) throw new Error("chief receipt belongs to another trial");
    if (current.event === "intent" && current.sha && previous?.landed === current.sha) next("landed", { landedAt: Date.parse(entry.at), detail: "recovered committed ref transaction" });
    else if (underway(current) || current.event === "intent") return next(current.undo ? "reverse_failed" : "refused", { detail: "interrupted before landing" });
    const inverse = current.undo && current.event === "landed";
    const landed = inverse ? current.sha : current.change;
    if (!landed || previous?.landed !== landed) throw new Error("missing chief ownership receipt");
    // Only a process started after the landing, from a build that has it, runs the change.
    if (current.runtime.process === runtime.process || !current.landedAt || runtime.started <= current.landedAt) return;
    if (!(await matches(target!, head, runtime.revision, signal, landed))) return;
    if (inverse) {
      tried = true;
      return next("reversed", { observedUnder: runtime });
    }
    prior = current.after ?? prior;
    active = true;
    if (current.event === "landed") next("active", { observedUnder: runtime, detail: `running ${runtime.revision}` });
    else next(current.event, { observedUnder: runtime, detail: `continued under ${runtime.revision}` });
  }

  /** The chief itself writes the change, in a turn of its own. */
  async function edit(trial: Change, cwd: string, own: string): Promise<string> {
    const prompt = `CHIEF OF STAFF, this separate turn alone authorizes you to implement one measured Spur change yourself. ${describe(trial)}. ` +
      `Work only in ${cwd}, branch ${own} from ${trial.base}. Read AGENTS.md there. Edit packages/spur/src TypeScript, add a meaningful failing-before regression in tests/unit/spur*.test.ts, and update docs/guide/spur.md if needed. ` +
      "Make exactly one commit as the configured Git user with all hooks. No other worktree, ref change, delegation, job, remote operation, push, live build or restart. Tack checks and lands it. " + protectedRules;
    state.chiefEditing = true;
    try {
      const answer = await chiefTalk.within((agent) => {
        ready();
        if (!spare() || run.busy.chief) throw new Error("no spare chief turn");
        return calls.serve<Answer<typeof edited>>(prompt, { label: `change-${trial.id}`, phase: "Implement", schema: edited, cwd, worktree: true, resume: agent && { ...agent, say: prompt } });
      });
      if (!answer) throw new Error("chief gave no commit");
      return answer.sha;
    } finally {
      state.chiefEditing = false;
    }
  }

  /** One commit, from the edit or the reversal to the target branch; whatever is not right on the way throws. */
  async function attempt(request: Request, undo: boolean, baseline?: ReturnType<typeof cohort>) {
    ready();
    const base = await repo.head(branch);
    if (!base || !(await matches(target!, base, runtime.revision, signal, undo ? current!.change : undefined))) throw new Error("cannot match the loaded build to the target");
    if (undo) {
      if (!current!.change || owner!.previous?.landed !== current!.change) throw new Error("no ownership receipt for reversal");
      next("reverting", { undo, base, sha: undefined });
    } else {
      if (!baseline || cohort(request)?.conditions !== baseline.conditions) throw new Error("settings changed");
      record({ id: randomUUID(), seq: 1, key, checkout, branch, check, project, event: "begun", request, ...baseline, runtime, original: base, base, undo });
    }
    const trial = current!;
    await withCandidate(target!, base, signal, async (tree) => {
      ready();
      const sha = undo ? await tree.undo(trial.change!) : await edit(trial, tree.cwd, tree.branch);
      const proved = async () => {
        ready();
        await tree.verify(sha);
        ready();
      };
      await proved();
      next("candidate", { sha, change: undo ? trial.change : sha });
      const result = await tree.check();
      if (!result.ok) throw new Error(`check failed: ${result.output.slice(-500)}`);
      await proved();
      next("checked");
      if (!spare()) throw new Error("no spare reviewer place or budget");
      const review = await calls.serve<Answer<typeof inspected>>(
        `Independently inspect git diff ${base} ${sha} in ${tree.cwd}. Answer for exactly ${sha}. Read only. Decide only (1) correctness: ` +
          (undo ? `is this exactly the safe inverse of ${trial.change}?` : `does this do what it claims with a meaningful failing-before regression? ${describe(trial)}`) +
          " (2) whether every protected rule is preserved. " + protectedRules,
        { label: `inspect-${trial.id}`, phase: "Review", by: "rein", readOnly: true, cwd: tree.cwd, schema: inspected },
      );
      if (review?.sha !== sha || !review.correct || !review.preserved || !review.why.trim()) throw new Error(`Rein did not approve: ${review?.why ?? "missing verdict"}`);
      next("approved", { detail: review.why });
      await proved();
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
      if (!initializing && current && underway(current)) next(current.undo ? "reverse_failed" : "refused", { detail });
      else tell(`Spur change: ${detail}`);
    }).finally(() => { working = false; });
    run.spawn(task);
    return task;
  }

  function propose({ area, ...rest }: Request) {
    const request = { ...rest, ...(area && { area }) };
    if (working || unavailable || tried || !owner || (current && !terminal(current))) return tell("Spur change deferred: another trial or unavailable branch");
    if (!request.reason.trim() || !request.effect.trim() || (area && !settings.fields.some(({ id }) => id === area))) return tell("Invalid Spur change");
    if (!spare()) return tell("Spur change deferred: no spare place or budget");
    const baseline = cohort(request);
    if (!baseline || baseline.before.n < ENOUGH[request.measure] || baseline.before.value <= 0) return tell("Spur change deferred: too few comparable observations or advice on trial");
    tried = true;
    launch(() => attempt(request, false, baseline));
  }

  /** Called after dispatch, so project work gets first choice of places. */
  function observe() {
    if (working || unavailable || !active || !current || tried || stopping() || signal.aborted) return;
    const { request, before, event } = current;
    const undoing = event === "reverse" || event === "reverse_failed";
    if (!undoing && seen === journal.written().length) return;
    seen = journal.written().length;
    const now = cohort(request);
    if (now?.conditions !== current.conditions) return;
    if (!undoing) {
      const n = now.before.n + prior.n;
      if (now.before.n === 0) return;
      const after = { n, value: (now.before.n * now.before.value + prior.n * prior.value) / n };
      if (n < ENOUGH[request.measure]) {
        if (current.after?.n !== n) next("sample", { after });
        return;
      }
      if (improved(before, after)) {
        tried = true;
        return next("kept", { after });
      }
      next("reverse", { after, undo: true });
    }
    if (!spare()) return;
    tried = true;
    launch(() => attempt(request, true));
  }

  return {
    start: () => { initialized = launch(start, true); },
    initialized: () => initialized,
    propose, observe,
    status: () => (current ? describe(current) : "no prior change") + (unavailable ? ` (unavailable: ${unavailable})` : ""),
    async close() {
      if (!owner) return;
      // After a crash the pin or the receipt still names the last record; nothing is unlinked once the branch is given up.
      try {
        if (pinned && terminal(current!)) {
          await owner.resolve(name);
          rmSync(pin);
        }
      } finally {
        await owner.release(pinned ? name : undefined);
      }
    },
  };
}
