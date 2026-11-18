export const meta = {
  name: "auto-iterate",
  description: "Close a project's capability and speed gaps against an oracle, wave by wave: census, algorithm, implement, oracle + speed gate, simplify, merge, clean up",
  whenToUse: "Unattended iteration on a code base that has a reference implementation (Atomiverse vs PySCF, CP2K, LAMMPS, MetalWalls...). Pass target, goal and oracle; everything else has defaults.",
  phases: [
    { title: "Bootstrap", detail: "branch, rules, ledger" },
    { title: "Census", detail: "gaps vs the oracle, ranked" },
    { title: "Research", detail: "the oracle's algorithm, cited" },
    { title: "Implement", detail: "own worktree, scoped build" },
    { title: "Verify", detail: "scoped tests, oracle accuracy, speed ratio" },
    { title: "Simplify", detail: "shrink the diff, same commands" },
    { title: "Merge", detail: "greens into the target branch" },
    { title: "Cleanup", detail: "worktrees, merged branches, builds" },
    { title: "Ledger", detail: "done / blocked / pending" },
  ],
}

// Translated from Atomiverse's Grok loops (.grok/workflows/_templates/
// oracle-capability-loop-template.rhai, gpw-perf-loop.rhai, hf-posthf.rhai)
// onto DSH's engine. Grok's agent(...).success/.output becomes the value or
// null; budget() is the agents counter below; complete() is return.

const a = args ?? {}
const target = a.target ?? "this repository"
const goal = a.goal ?? "close the largest capability or performance gap against the oracle"
const oracle = a.oracle ?? "the reference implementation named in the project's docs"
const mode = ["capability", "perf", "both"].includes(a.mode) ? a.mode : "both"
const targetBranch = a.target_branch ?? ""
const staff = Math.min(Math.max(a.staff ?? 2, 1), 8)
const maxWaves = Math.min(Math.max(a.max_waves ?? 3, 1), 30)
const maxAgents = Math.max(a.max_agents ?? 120, 12)
const maxRatio = a.max_ratio ?? 10
const requirePerf = a.require_perf ?? true
const minSpeedup = a.min_speedup ?? 1.05
const stallWaves = a.stall_waves ?? 2
const maxFailWaves = a.max_fail_waves ?? 3
const ledger = a.ledger ?? `.tack/iterate/${String(target).toLowerCase().replace(/[^a-z0-9]+/g, "-")}.md`
const forbidden = Array.isArray(a.forbidden_commands) ? a.forbidden_commands : []
const branchPrefix = a.branch_prefix ?? "wf/"

let agentsUsed = 0
const budgetLeft = () => maxAgents - agentsUsed
const run = async (prompt, opts) => {
  agentsUsed += 1
  return agent(prompt, opts)
}

let law = `TARGET: ${target}. GOAL: ${goal}. ORACLE: ${oracle}. `
law += "Read the repository's own agent rules first (CLAUDE.md, AGENTS.md, .claude/specs/INDEX.md when present) and follow them over anything here. "
if (a.law) law += `PROJECT LAW: ${a.law} `
if (a.gap_sources) law += `GAP SOURCES: ${a.gap_sources}. `
if (a.build) law += `BUILD (scoped, never the whole tree): ${a.build}. `
if (a.test) law += `TESTS (scoped to what you changed, plus the one regression case you own): ${a.test}. `
if (forbidden.length > 0) law += `FORBIDDEN COMMANDS: ${forbidden.join(" | ")}. A green that ran one of these is rejected. `
law += "ORACLE NUMBERS come from running the oracle offline (a pin script checked into the repo), never from this code's own output. "
law += "Transplant the oracle's algorithm from its source and cite the files and functions; do not re-derive it. "
law += "Never push, never force, never reset the target branch, never delete a branch that is not fully merged. "
law += "DISK: wipe build directories you created when your step ends; never delete sources, tests, specs or .git. "
law += "Report outcomes exactly: a step you could not run is blocked with the reason, never green. "

const itemSchema = {
  type: "object",
  required: ["slug", "kind", "title", "acceptance"],
  properties: {
    slug: { type: "string", description: "kebab-case id, stable across waves" },
    kind: { type: "string", enum: ["capability", "perf"] },
    title: { type: "string" },
    rationale: { type: "string" },
    oracle_ref: { type: "string", description: "oracle files/functions that define the behaviour" },
    files: { type: "string", description: "files in this repo likely to change" },
    acceptance: { type: "string", description: "observable + tolerance (capability) or benchmark + target speedup (perf)" },
    benchmark: { type: "string", description: "the system and command timed against the oracle" },
  },
}
const censusSchema = {
  type: "object",
  required: ["gaps_remaining", "items", "summary"],
  properties: {
    gaps_remaining: { type: "integer" },
    items: { type: "array", items: itemSchema },
    summary: { type: "string" },
  },
}
const researchSchema = {
  type: "object",
  required: ["status", "algorithm", "oracle_files", "plan"],
  properties: {
    status: { type: "string", enum: ["ok", "blocked"] },
    algorithm: { type: "string" },
    oracle_files: { type: "string" },
    plan: { type: "string" },
    pin_command: { type: "string", description: "how to produce the oracle pin offline" },
    risks: { type: "string" },
  },
}
const stageSchema = {
  type: "object",
  required: ["status", "summary"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    worktree_path: { type: "string" },
    branch: { type: "string" },
    head_sha: { type: "string" },
    build_command: { type: "string" },
    test_commands: { type: "string" },
  },
}
const verifySchema = {
  type: "object",
  required: ["status", "summary", "accuracy_ok", "test_commands"],
  properties: {
    status: { type: "string", enum: ["green", "red", "blocked"] },
    summary: { type: "string" },
    test_commands: { type: "string" },
    accuracy_ok: { type: "boolean" },
    max_error: { type: "string" },
    tolerance: { type: "string" },
    t_impl_s: { type: "number", description: "wall time of this code on the benchmark" },
    t_oracle_s: { type: "number", description: "wall time of the oracle on the same benchmark and threads" },
    t_before_s: { type: "number", description: "perf items: wall time on the target branch before the change" },
    perf_exempt: { type: "boolean" },
    perf_exempt_reason: { type: "string" },
  },
}
const mergeSchema = {
  type: "object",
  required: ["status", "summary", "merged", "failed"],
  properties: {
    status: { type: "string" },
    summary: { type: "string" },
    merged: { type: "array", items: { type: "string" } },
    failed: { type: "array", items: { type: "string" } },
    head: { type: "string" },
  },
}
const simpleSchema = {
  type: "object",
  required: ["status", "summary"],
  properties: { status: { type: "string" }, summary: { type: "string" }, branch: { type: "string" } },
}

const usedForbidden = (commands) => forbidden.find((needle) => String(commands ?? "").includes(needle))
const green = (r) => r !== null && r !== undefined && r.status === "green"

/** The speed gate: capability work stays within max_ratio of the oracle; perf work must beat the target branch. */
function perfVerdict(item, v) {
  if (v.perf_exempt === true) return { ok: true, note: `perf exempt: ${v.perf_exempt_reason ?? "no reason given"}` }
  const ratio = v.t_impl_s && v.t_oracle_s ? v.t_impl_s / v.t_oracle_s : undefined
  if (item.kind === "perf") {
    const speedup = v.t_before_s && v.t_impl_s ? v.t_before_s / v.t_impl_s : undefined
    if (speedup === undefined) return { ok: false, note: "no before/after timing" }
    return { ok: speedup >= minSpeedup, note: `speedup ${speedup.toFixed(2)}x${ratio ? `, ${ratio.toFixed(2)}x oracle` : ""}` }
  }
  if (!requirePerf) return { ok: true, note: ratio ? `${ratio.toFixed(2)}x oracle (not gated)` : "untimed (not gated)" }
  if (ratio === undefined) return { ok: false, note: "no timing against the oracle" }
  return { ok: ratio <= maxRatio, note: `${ratio.toFixed(2)}x oracle (limit ${maxRatio}x)` }
}

// ── Bootstrap ────────────────────────────────────────────────────────────────
phase("Bootstrap")
const boot = await run(
  law + `BOOTSTRAP. Report the repository root and the branch work merges into${targetBranch ? ` (requested: ${targetBranch}; it must exist)` : " (the current branch unless the rules name one)"}. ` +
    `Make sure ${ledger} exists (create it with sections ## pending, ## in_progress, ## done, ## blocked if missing, and commit it alone as "chore(iterate): ledger"). ` +
    "List leftover worktrees and branches under the prefix " + branchPrefix + " from earlier runs (do not remove them). Return status, summary, branch.",
  { label: "bootstrap", schema: simpleSchema },
)
if (boot === null || boot.status === "blocked") return { status: "blocked", summary: boot?.summary ?? "bootstrap failed" }
const branch = boot.branch || targetBranch || "the current branch"
log(`target ${target}, merge into ${branch}, mode ${mode}, staff ${staff}, waves ≤ ${maxWaves}`)

const landed = []
const blocked = []
let wave = 0
let lastGaps = -1
let noWork = 0
let failStreak = 0
let stop = "max_waves"

while (wave < maxWaves) {
  if (budgetLeft() < 4 + staff * 4) {
    stop = "budget"
    break
  }
  wave += 1
  const w = `w${wave}`

  // ── Census ─────────────────────────────────────────────────────────────────
  phase("Census")
  const skip = [...landed, ...blocked.map((b) => b.slug)]
  const census = await run(
    law + `GAP CENSUS wave ${wave} on ${branch}. Compare ${oracle} (and the gap sources) with this tree as it is now. ` +
      (mode === "capability" ? "Capability gaps only. " : mode === "perf" ? "Performance gaps only: hot paths where this code is slower than the oracle on the same system; profile before ranking. " : "Capability gaps and performance gaps both; a capability that exists but is far slower than the oracle is a perf gap. ") +
      `A foothold is not a closed capability. Read ${ledger}: its pending and blocked entries are candidates; do not repeat: ${skip.length ? skip.join(", ") : "none"}. ` +
      `Pick at most ${staff} independent items (different files, so they can be built in parallel), largest value first. Rewrite the ## pending section of ${ledger} with the full ranked list and commit only that file. ` +
      "gaps_remaining counts every open gap you found, including those you did not pick.",
    { label: `census-${w}`, schema: censusSchema },
  )
  if (census === null) {
    failStreak += 1
    if (failStreak >= maxFailWaves) {
      stop = "census_failed"
      break
    }
    continue
  }
  lastGaps = census.gaps_remaining
  const items = census.items.filter((item) => !skip.includes(item.slug)).slice(0, staff)
  log(`census ${w}: ${census.summary} (gaps ${lastGaps}, taking ${items.map((i) => i.slug).join(", ") || "none"})`)
  if (items.length === 0) {
    noWork += 1
    if (lastGaps === 0) {
      stop = "no_gaps"
      break
    }
    if (noWork >= stallWaves) {
      stop = "census_stalled"
      break
    }
    continue
  }
  noWork = 0

  // ── Research → Implement → Verify → Simplify, per item ────────────────────
  const results = await pipeline(
    items,
    async (item) => {
      const found = await run(
        law + `RESEARCH ${item.slug} (${item.kind}): ${item.title}. Acceptance: ${item.acceptance}. ` +
          `Find how ${oracle} does it: open its source (${item.oracle_ref ?? "locate it"}) and name the files and functions; for perf, also the data layout and library calls that make it fast. ` +
          "Write the plan as the steps a worker follows in this repo, and the offline command that produces the oracle pin. Edit nothing. status=blocked if the oracle has no corresponding algorithm.",
        { label: `research-${item.slug}`, phase: "Research", schema: researchSchema, capability_mode: "read-only" },
      )
      return { item, research: found }
    },
    async (s) => {
      if (s.research === null || s.research.status !== "ok") return { ...s, impl: null }
      const impl = await run(
        law + `IMPLEMENT ${s.item.slug} (${s.item.kind}) on a new branch ${branchPrefix}${s.item.slug} from ${branch}. ` +
          `Algorithm: ${s.research.algorithm}. Oracle sources: ${s.research.oracle_files}. Plan: ${s.research.plan}. ` +
          `Write or update the spec first if the rules ask for one. Implement, add the unit tests for exactly this change, ${s.item.kind === "capability" ? `add the oracle pin (${s.research.pin_command ?? "offline"}) and its regression case, ` : "keep results bit-for-bit or within the existing tolerance, "}` +
          "build only the targets you touched, and commit on the branch. status=green only if that scoped build succeeded; put the exact build command in build_command. Return worktree_path, branch and head_sha.",
        { label: `impl-${s.item.slug}`, phase: "Implement", schema: stageSchema, isolation: "worktree" },
      )
      return { ...s, impl }
    },
    async (s) => {
      if (!green(s.impl) || !s.impl.worktree_path) return { ...s, verify: null }
      const v = await run(
        law + `VERIFY ${s.item.slug} in worktree ${s.impl.worktree_path} (branch ${s.impl.branch}); cd there for every command. ` +
          "1) Run only the unit tests this branch added or changed, and the one regression case it owns. " +
          `2) Accuracy: compare against the offline ${oracle} pin; accuracy_ok only within the tolerance already used for that observable (${s.item.acceptance}); report max_error and tolerance. ` +
          `3) Speed: on ${s.item.benchmark ?? "the item's benchmark"}, time this code and ${oracle} with the same threads and input (best of 3, warm); report t_impl_s and t_oracle_s${s.item.kind === "perf" ? `, and t_before_s on ${branch} built the same way` : ""}. perf_exempt only when timing cannot mean anything (say why). ` +
          "Fix nothing in this step. status=green only if the tests passed and accuracy_ok. Put every command in test_commands. Wipe the build directory you made, if any, only after timing.",
        { label: `verify-${s.item.slug}`, phase: "Verify", schema: verifySchema },
      )
      return { ...s, verify: v }
    },
    async (s) => {
      if (!green(s.verify) || s.verify.accuracy_ok !== true) return { ...s, simplify: null }
      const bad = usedForbidden(s.verify.test_commands)
      if (bad !== undefined) return { ...s, simplify: null, rejected: `verify ran a forbidden command: ${bad}` }
      const speed = perfVerdict(s.item, s.verify)
      if (!speed.ok) return { ...s, simplify: null, rejected: `speed gate: ${speed.note}`, speed }
      const simp = await run(
        law + `SIMPLIFY ${s.item.slug} in worktree ${s.impl.worktree_path}: only the diff of ${s.impl.branch} against ${branch}. ` +
          "Remove duplication, pass-through wrappers, dead parameters and debug output; keep behaviour. Re-run exactly these commands and nothing else: " + s.verify.test_commands + ". Commit. status=green only if they pass.",
        { label: `simplify-${s.item.slug}`, phase: "Simplify", schema: stageSchema },
      )
      return { ...s, simplify: simp, speed }
    },
  )

  const greens = []
  for (const r of results) {
    if (r === null) continue
    const why =
      r.research === null ? "research failed" :
      r.research.status !== "ok" ? `research blocked: ${r.research.plan}` :
      !green(r.impl) ? `implement: ${r.impl?.summary ?? "failed"}` :
      !green(r.verify) || r.verify.accuracy_ok !== true ? `verify: ${r.verify?.summary ?? "failed"}` :
      r.rejected ?? (!green(r.simplify) || usedForbidden(r.simplify.test_commands) ? `simplify: ${r.simplify?.summary ?? "failed"}` : undefined)
    if (why === undefined) greens.push({ slug: r.item.slug, kind: r.item.kind, branch: r.impl.branch, worktree: r.impl.worktree_path, speed: r.speed?.note, max_error: r.verify.max_error })
    else blocked.push({ slug: r.item.slug, wave, why, branch: r.impl?.branch })
    log(`${r.item.slug}: ${why === undefined ? `green (${r.speed?.note ?? ""})` : why}`)
  }

  // ── Merge ──────────────────────────────────────────────────────────────────
  let merged = []
  if (greens.length > 0) {
    phase("Merge")
    const m = await run(
      law + `MERGE wave ${wave} into ${branch}, one branch at a time with git merge --no-ff, in this order: ${JSON.stringify(greens)}. ` +
        "After each merge rebuild only the touched targets and rerun that branch's own tests; on a conflict or a red, abort that merge (git merge --abort or reset to the commit before it, never past it) and list it in failed. No push. Leave worktree removal to Cleanup.",
      { label: `merge-${w}`, schema: mergeSchema },
    )
    merged = m?.merged ?? []
    for (const slug of m?.failed ?? []) blocked.push({ slug, wave, why: "merge failed" })
    landed.push(...merged)
  }
  failStreak = merged.length === 0 ? failStreak + 1 : 0

  // ── Cleanup (always) ─────────────────────────────────────────────────────
  phase("Cleanup")
  const slugs = items.map((i) => i.slug)
  await run(
    law + `CLEANUP wave ${wave}. Items: ${JSON.stringify(slugs)}; merged: ${JSON.stringify(merged)}. ` +
      `1) For each worktree of these items (git worktree list), wipe its build directories, then git worktree remove it. 2) git branch -d ${branchPrefix}<slug> only for merged ones (never -D); keep unmerged branches for a later wave. ` +
      "3) Wipe leftover build directories in the main checkout that this wave created. 4) git worktree prune. No feature work. Return status and summary.",
    { label: `cleanup-${w}`, schema: simpleSchema },
  )

  // ── Ledger ─────────────────────────────────────────────────────────────────
  phase("Ledger")
  await run(
    law + `LEDGER wave ${wave}. Update ${ledger}: move ${JSON.stringify(merged)} to ## done with the date and their speed notes ${JSON.stringify(greens.filter((g) => merged.includes(g.slug)).map((g) => ({ slug: g.slug, speed: g.speed, max_error: g.max_error })))}; ` +
      `record ${JSON.stringify(blocked.filter((b) => b.wave === wave))} under ## blocked with the reason and the kept branch; leave ## pending as the census wrote it minus what moved. ` +
      "If the project keeps a roadmap row for a merged item, flip it there too. Commit only those files as \"chore(iterate): wave " + wave + "\". Return status and summary.",
    { label: `ledger-${w}`, schema: simpleSchema },
  )

  if (failStreak >= maxFailWaves) {
    stop = "fail_streak"
    break
  }
}

return {
  status: stop,
  target,
  branch,
  waves: wave,
  landed,
  blocked,
  gaps_remaining: lastGaps,
  agents_used: agentsUsed,
  ledger,
}
