/** What each agent has to answer, in the JSON Schema subset the engine accepts. */

import { SETTABLE } from "../core/effort.js";
import { ADVISED, ALL, MEASURES } from "./tuning.js";
import type { Decision } from "./types.js";

export type Schemas = ReturnType<typeof schemas>;

export function schemas(areas: readonly { id: string; name: string }[], change = false) {
  const backendSchema = {
    type: "object",
    required: ["name", "toolchain", "device"],
    properties: {
      name: { type: "string" },
      toolchain: { type: "boolean", description: "its compiler/SDK is installed and the project can be configured for it" },
      device: { type: "boolean", description: "a device of this kind is present on this host" },
      remote: { type: "boolean", description: "no local device, but a cluster molq knows offers one (tests and timings run there)" },
      build: { type: "string", description: "scoped configure+build command for this backend" },
      test: { type: "string", description: "how this backend's tests are selected" },
      notes: { type: "string" },
    },
  };
  const bootSchema = {
    type: "object",
    required: ["status", "summary", "branch", "backends"],
    properties: {
      status: { type: "string" },
      summary: { type: "string" },
      branch: { type: "string" },
      backends: { type: "array", items: backendSchema },
    },
  };
  const evidenceSchema = {
    type: "array",
    items: {
      type: "object",
      required: ["backend", "entry_point", "public", "command", "state", "path"],
      properties: {
        backend: { type: "string" },
        entry_point: { type: "string", description: "what a user calls: the public API, command or input file" },
        public: { type: "boolean", description: "false for an internal setter, a test-only hook or a unit test" },
        command: { type: "string" },
        action: { type: "string", description: "what was exercised, with which input" },
        state: { type: "string", description: "the observed result: values against the reference, files written" },
        path: { type: "string", description: "the captured output under EVIDENCE" },
      },
    },
  };
  const problemsSchema = {
    type: "array",
    description: "only what must be fixed before the branch may merge; [] when nothing must",
    items: {
      type: "object",
      required: ["title", "kind", "where", "evidence", "expected", "pre_existing"],
      properties: {
        title: { type: "string", description: "short; keep the title of a problem you were given that is still there" },
        kind: { type: "string", enum: ["bug", "gate", "rule", "docs"] },
        where: { type: "string", description: "file:line" },
        evidence: {
          type: "string",
          description: "bug: the exact command and the output it printed; gate: what was loosened; rule: the rule's own words and its file; docs: what the page says and what running it shows, or the behaviour no page mentions",
        },
        expected: { type: "string", description: "what it must be instead" },
        pre_existing: { type: "boolean", description: "the target branch has it too, and this branch neither copied it nor made it reachable" },
      },
    },
  };
  const itemSchema = {
    type: "object",
    required: ["slug", "kind", "title", "acceptance", "theory", "after", ...(areas.length ? ["area"] : [])],
    properties: {
      ...(areas.length ? { area: { type: "string", enum: areas.map(({ id }) => id), description: "the area this item moves forward" } } : {}),
      slug: { type: "string", description: "kebab-case id, stable across waves" },
      kind: { type: "string", enum: ["capability", "backend", "perf", "refactor", "tooling"], description: "refactor: a better structure with unchanged behaviour, only for an entry a review left in the ledger" },
      title: { type: "string" },
      rationale: { type: "string" },
      oracle_ref: { type: "string", description: "oracle files/functions that define the behaviour, and where the reference numbers come from: the program that computes them here, or the publication or data set with its table" },
      files: { type: "string", description: "files in this repo likely to change" },
      backends: { type: "array", items: { type: "string" }, description: "backends this item must deliver (backend items: the missing ones)" },
      entry_point: { type: "string", description: "the public entry point a user reaches it through" },
      shared_cause: { type: "string", description: "the one cause behind every gap this item closes ('' when it closes one)" },
      closes: { type: "array", items: { type: "string" }, description: "ids of the other gaps (map, ledger, feedback) this item closes" },
      irreversible: { type: "string", description: "effects a git revert would not undo (data migration, published format, external writes); '' when none" },
      acceptance: { type: "string", description: "observable + tolerance (absolute or relative; a relative one with the absolute floor under which it does not count), and the benchmark + target speedup" },
      benchmark: { type: "string", description: "what is timed against the oracle: the kind of system, the smallest size that answers the question (SIZE in BENCHMARK) with why it is large enough, and the command" },
      continue_branch: { type: "string", description: "set for unfinished work from an earlier run (ledger ## in_progress, or a kept branch): the branch to continue" },
      continue_why: { type: "string", description: "with continue_branch: where the last attempt stopped" },
      theory: { type: "boolean", description: "false when what to change is clear from this item and the code (a rule to enforce, a wrong bound, a missing check): the worker who writes then begins at once, so acceptance, rationale and files must say all it needs. A schema, an interface, a format or another choice of design is settled by whoever writes, and needs none. true only when a numerical method or an algorithm has to be understood, derived or designed first" },
      touches: { type: "array", items: { type: "string" }, description: "with theory=false: the existing files this item edits, as repository-relative paths; [] otherwise" },
      after: { type: "array", items: { type: "string" }, description: "slugs of the items that bring what this one builds on and the tree does not have; it is not begun before they are merged. [] when you looked and all of it is there" },
    },
  };
  const handoverSchema = {
    type: "object",
    required: ["files", "decided", "open", "test"],
    description: "for the agent that goes on with this item after you and has seen nothing of what you saw",
    properties: {
      files: {
        type: "array",
        description: "the files you opened that this agent needs, the most needed first, at most 20",
        items: {
          type: "object",
          required: ["path", "shows"],
          properties: {
            path: { type: "string", description: "repository-relative path with the lines, as path:from-to" },
            shows: { type: "string", description: "what is there that the item depends on, exactly enough that nobody opens the file only to learn it: names with their signatures, values, invariants, who calls it" },
          },
        },
      },
      decided: { type: "string", description: "which approach you took and which you rejected, each with its reason or the measurement behind it" },
      open: { type: "string", description: "what is unfinished, and what you are not sure of; '' when nothing" },
      test: { type: "string", description: "the quickest command that builds and tests this change; '' when there is none yet" },
    },
  };
  const questionSchema = {
    type: "object",
    required: ["stuck", "options", "prefers", "rest_done"],
    description: "only with status=blocked: what you cannot decide or find out by yourself. The lead of your area answers, and you go on where you were. Commit what you have first",
    properties: {
      stuck: { type: "string", description: "where you stand and what stops you, complete in itself, with the files and numbers it rests on" },
      options: { type: "string", description: "the ways to go on that you see, and what speaks for each" },
      prefers: { type: "string", description: "the one you would take, and why" },
      rest_done: { type: "boolean", description: "true when everything else of this step is done, committed and green, and the branch computes what it must without this" },
    },
  };
  const briefsSchema = {
    type: "array",
    description: "changes to the briefs of the areas, only as the step asks for them; [] when none. A part you leave out stays as it is; one you give replaces the old text, so carry over what is still right. Plain text, at most 1500 characters a part: every agent of the area reads it",
    items: {
      type: "object",
      required: ["area"],
      properties: {
        area: { type: "string", description: "the id of the area" },
        code: { type: "string", description: "which file holds what: paths with the names in them that matter and how they hang together" },
        oracle: { type: "string", description: "which part of the oracle defines what, and which code here answers to it" },
        commands: { type: "string", description: "the quickest commands that build and test this area, and what they need" },
        conventions: { type: "string", description: "how things are done here, and the decisions that hold for coming items, each with its reason" },
        pitfalls: { type: "string", description: "what went wrong or cost time, and approaches that were tried in vain, with why" },
      },
    },
  };
  const censusSchema = {
    type: "object",
    required: ["gaps_remaining", "items", "summary"],
    properties: { gaps_remaining: { type: "integer" }, items: { type: "array", items: itemSchema }, summary: { type: "string" }, briefs: briefsSchema },
  };
  const researchSchema = {
    type: "object",
    required: ["status", "algorithm", "oracle_files", "plan", "handover"],
    properties: {
      status: { type: "string", enum: ["ok", "blocked"] },
      algorithm: { type: "string", description: "what the oracle computes and how, step by step" },
      complexity: { type: "string", description: "cost in time and memory, and where it goes" },
      oracle_files: { type: "string" },
      plan: { type: "string", description: "steps a worker follows in this repo, CPU path first" },
      optimizations: { type: "string", description: "what makes it fast: algorithmic shortcuts, data layout, batching, the library calls the oracle uses" },
      backend_design: { type: "string", description: "per backend: kernel decomposition, memory layout, transfers, libraries (cuBLAS, cuSOLVER, ...)" },
      pin_command: { type: "string", description: "how to produce the oracle pin offline" },
      touches: { type: "array", items: { type: "string" }, description: "every existing file of this repository the plan edits, as repository-relative paths (files, not directories)" },
      rewrites: {
        type: "array",
        items: { type: "string" },
        description: "those of touches that the plan splits, moves, renames or restructures as a whole, so that another branch's edits anywhere in them could not be merged by git: nobody else can work on such a file meanwhile. [] when it only adds code or changes some functions, which belong in changes",
      },
      changes: {
        type: "array",
        items: { type: "string" },
        description: "existing functions, classes or kernels whose own lines the plan changes, each as path#name; not those it only calls or adds beside, nor one that only registers things and gets a few lines more from every item. Two items that change the same one are done one after the other",
      },
      waits_for: {
        type: "array",
        items: { type: "string" },
        description: "slugs of prerequisite items that must be merged before this item can be implemented; [] when none",
      },
      risks: { type: "string" },
      handover: handoverSchema,
    },
  };
  const waitsForSchema = {
    type: "array",
    items: { type: "string" },
    description: 'only when not green: what must happen elsewhere before this item can be finished, as slugs of other items of the ledger, or "owner" for a decision that is not yours to take: an agent that had no part in the item takes it; [] when another attempt can finish it now',
  };
  const noOracleTime = { type: "string", description: "only when the oracle cannot run this calculation at all: what it lacks, and how you made sure; never because timing it is laborious. '' when t_oracle_s is given" };
  const oracleThreads = { type: "integer", description: "CPU threads that really computed in t_oracle_s, found the same way as threads: many programs stay on one until an option says otherwise; 0 without that time" };
  const backendResultSchema = {
    type: "object",
    required: ["backend", "built", "ran", "threads"],
    properties: {
      backend: { type: "string" },
      built: { type: "boolean" },
      ran: { type: "boolean", description: "tests and timings ran on a device" },
      tests_ok: { type: "boolean" },
      accuracy_ok: { type: "boolean", description: "CPU: vs the oracle pin; others: vs CPU and the pin" },
      max_error: { type: "string" },
      t_s: { type: "number", description: "wall time on the benchmark" },
      threads: { type: "integer", description: "CPU threads that really computed in that timing, processes times threads: from the program's own report or its busy threads, never the number asked for; 0 when untimed" },
      t_before_s: { type: "number", description: "same backend on the target branch, built the same way (perf items)" },
      notes: { type: "string" },
    },
  };
  const resourceLogsSchema = {
    type: "array",
    description: "job telemetry read from `molq job status` / `molq job logs` (stderr, gpu, watchdog) or build logs so Spur updates the Pareto resource frontier",
    items: {
      type: "object",
      properties: {
        task_class: { type: "string", enum: ["build", "test", "bench", "verify", "port", "custom"] },
        backend: { type: "string" },
        cluster: { type: "string" },
        job_ref: { type: "string" },
        cpus: { type: "integer" },
        memory_gib: { type: "number" },
        gpus: { type: "integer" },
        time_limit_seconds: { type: "integer" },
        queue_s: { type: "number", description: "seconds waited in queue before starting" },
        run_s: { type: "number", description: "execution wall seconds" },
        peak_rss_gib: { type: "number" },
        cpu_util_pct: { type: "number" },
        gpu_util_pct: { type: "number" },
        exit_code: { type: "integer" },
        outcome: { type: "string", enum: ["ok", "oom", "timeout", "gpu_idle", "overqueued", "failed"] },
        cache_hit: { type: "boolean" },
        raw_log_excerpt: { type: "string", description: "optional raw status/log snippet for host-side parsing" },
        note: { type: "string" },
      },
    },
  };
  const stageSchema = {
    type: "object",
    required: ["status", "summary", "handover"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      worktree_path: { type: "string" },
      branch: { type: "string" },
      head_sha: { type: "string" },
      build_command: { type: "string" },
      test_commands: { type: "string" },
      docs: { type: "string", description: "the user documentation this step changed, or why none was needed" },
      backends: { type: "array", items: backendResultSchema, description: "the benchmark as timed at head_sha, for each backend you timed" },
      t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input, if you timed it" },
      oracle_threads: oracleThreads,
      waits_for: waitsForSchema,
      same_obstacle: { type: "boolean", description: "not green, and what stops you is what stopped the last attempt" },
      question: questionSchema,
      handover: handoverSchema,
      resource_logs: resourceLogsSchema,
    },
  };
  const suggestionsSchema = {
    type: "array",
    items: {
      type: "object",
      required: ["title", "area", "when", "where", "problem", "change", "benefit"],
      properties: {
        title: { type: "string" },
        area: { type: "string", enum: ["architecture", "performance"] },
        when: { type: "string", enum: ["now", "later"], description: "now: inside this branch's own diff, small, and it needs no other file's design changed; later: larger than this item, an item of its own" },
        where: { type: "string", description: "file:line of the code it is about" },
        problem: { type: "string", description: "what is wrong today, from the code or a measurement" },
        change: { type: "string", description: "what to do instead, concretely enough for another worker" },
        benefit: { type: "string", description: "what it gains: for speed the measurement or cost argument behind it" },
      },
    },
  };
  const verifySchema = {
    type: "object",
    required: ["status", "summary", "test_commands", "backends", "oracle_threads"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      test_commands: { type: "string" },
      head_sha: { type: "string", description: "the commit verified" },
      evidence: evidenceSchema,
      negative_control: {
        type: "object",
        required: ["command", "broke", "failed"],
        properties: { command: { type: "string" }, broke: { type: "string", description: "what was broken on purpose, in a scratch copy" }, failed: { type: "boolean", description: "the check failed on the broken code" } },
      },
      gates_weakened: { type: "string", description: "existing assertion, tolerance, pin, benchmark or map requirement this branch loosened although neither the item's acceptance nor PROJECT LAW asks for it; '' when none" },
      irreversible: { type: "string", description: "effects of this branch a git revert would not undo; '' when none" },
      tolerance: { type: "string" },
      t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input" },
      oracle_threads: oracleThreads,
      no_oracle_time: noOracleTime,
      waits_for: waitsForSchema,
      backends: { type: "array", items: backendResultSchema },
      problems: problemsSchema,
      suggestions: suggestionsSchema,
      perf_exempt: { type: "boolean" },
      perf_exempt_reason: { type: "string" },
      resource_logs: resourceLogsSchema,
    },
  };
  const reviewSchema = {
    type: "object",
    required: ["summary", "problems", "suggestions"],
    properties: {
      summary: { type: "string", description: "the judgement in one or two sentences" },
      head_sha: { type: "string", description: "the commit read" },
      problems: problemsSchema,
      suggestions: suggestionsSchema,
    },
  };
  const recheckSchema = {
    type: "object",
    required: ["status", "summary", "problems", "full_check"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"], description: "red: a test fails" },
      summary: { type: "string" },
      problems: problemsSchema,
      full_check: { type: "boolean", description: "the repair changed behaviour beyond the problems, or so much code that the whole branch must be verified again; false for a reader, who reads all of the repair in this same answer" },
      head_sha: { type: "string", description: "the commit checked" },
      evidence: evidenceSchema,
      t_oracle_s: { type: "number" },
      oracle_threads: oracleThreads,
      backends: { type: "array", items: backendResultSchema, description: "timings, when this step was asked for them" },
      resource_logs: resourceLogsSchema,
    },
  };
  const simplifySchema = {
    type: "object",
    required: ["status", "summary", "handover"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      test_commands: { type: "string" },
      head_sha: { type: "string", description: "the branch head after this step" },
      review: {
        type: "array",
        items: { type: "object", required: ["title", "taken", "why"], properties: { title: { type: "string" }, taken: { type: "boolean" }, why: { type: "string" } } },
        description: "each review suggestion given to this step, by its title",
      },
      t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input, timed in this step" },
      oracle_threads: oracleThreads,
      no_oracle_time: noOracleTime,
      backends: { type: "array", items: backendResultSchema, description: "timings of the simplified branch: Optimize starts from them" },
      question: questionSchema,
      handover: handoverSchema,
      resource_logs: resourceLogsSchema,
    },
  };
  const optimizeSchema = {
    type: "object",
    required: ["status", "summary", "committed", "handover"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      hotspot: { type: "string", description: "what the profile showed" },
      change: { type: "string" },
      committed: { type: "boolean" },
      commit: { type: "string" },
      backend: { type: "string" },
      t_before_s: { type: "number" },
      t_after_s: { type: "number" },
      threads: { type: "integer", description: "CPU threads that really computed in t_before_s and t_after_s" },
      t_oracle_s: { type: "number", description: "the oracle on the same benchmark, threads and input, timed in the same job" },
      oracle_threads: oracleThreads,
      accuracy_ok: { type: "boolean" },
      waits_for: waitsForSchema,
      question: questionSchema,
      handover: handoverSchema,
      test_commands: { type: "string" },
      resource_logs: resourceLogsSchema,
    },
  };
  const mergedSchema = {
    type: "object",
    required: ["status", "summary", "rerun", "why"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      rerun: { type: "string", enum: ["nothing", "quick", "affected", "all"], description: "what has to be checked again after this merge" },
      why: { type: "string", description: "one sentence: what makes that enough" },
      elsewhere: { type: "boolean", description: "only when you were given a failed check: it fails in the same way on the target branch without this branch" },
      head_sha: { type: "string" },
    },
  };
  const culpritsSchema = {
    type: "object",
    required: ["cause", "summary", "culprits"],
    properties: {
      cause: { type: "string", enum: ["branches", "machine", "older"], description: "branches: merged ones broke it; machine: the code is right (disk, network, a killed job, a timeout under load); older: it failed before any of them" },
      summary: { type: "string" },
      culprits: { type: "array", items: { type: "object", required: ["slug", "tests", "why"], properties: { slug: { type: "string" }, tests: { type: "array", items: { type: "string" }, description: "the failures it causes, by their names in FAILING; [] when none were given" }, why: { type: "string", description: "the failing test, the file, and what its author must change" } } } },
    },
  };
  const retroSchema = {
    type: "object",
    required: ["summary", "findings"],
    properties: {
      summary: { type: "string" },
      findings: {
        type: "array",
        items: {
          type: "object",
          required: ["key", "detail", "count"],
          properties: {
            key: { type: "string", description: "kebab-case name of the cause, the same one every time it recurs" },
            detail: { type: "string" },
            count: { type: "integer", description: "times seen in the ledger's ## findings, this wave included" },
          },
        },
      },
      proposal: {
        type: "object",
        required: ["finding", "fix", "title", "acceptance"],
        properties: {
          finding: { type: "string", description: "key of the recurring finding it ends" },
          fix: { type: "string", enum: ["tool", "check"] },
          title: { type: "string" },
          files: { type: "string" },
          acceptance: { type: "string", description: "how to see that the finding can no longer happen unnoticed" },
        },
      },
      regressions: { type: "array", items: { type: "string" }, description: "what the product did before and no longer does" },
    },
  };
  /** What the chief sets for the agents: at the opening of a run, and at every look. */
  const settingsOfAgents = {
    effort: {
      type: "array",
      description: "how hard the agents think from now on; [] leaves it as it is",
      items: { type: "object", required: ["step", "effort"], properties: { step: { type: "string", enum: [ALL, ...ADVISED] }, effort: { type: "string", enum: [...SETTABLE] } } },
    },
    rounds: {
      type: "array",
      description: "how often the code of an item may be repaired before the item is skipped, 1 to 5; [] leaves it as it is",
      items: { type: "object", required: ["item", "rounds"], properties: { item: { type: "string", description: `slug of the item, or ${ALL}` }, rounds: { type: "integer" } } },
    },
  };
  const openingSchema = { type: "object", required: ["why", "effort", "rounds"], properties: { why: { type: "string", description: "one or two sentences" }, ...settingsOfAgents } };
  const steeringSchema = {
    type: "object",
    required: ["summary", "findings", "report"],
    properties: {
      ...retroSchema.properties,
      ...(change && {
        change: {
          type: "object", required: ["step", "measure", "reason", "effect"],
          properties: {
            step: { type: "string", enum: [...ADVISED] },
            measure: { type: "string", enum: [...MEASURES] },
            area: { type: "string" }, reason: { type: "string" }, effect: { type: "string" },
          },
        },
      }),
      report: { type: "string", description: "for the person who started the run, when the step asks for it; '' otherwise" },
      why: { type: "string", description: "one or two sentences: why you pulled the levers you pulled now; '' when you pulled none" },
      shares: {
        type: "array",
        description: "how the places are divided among the areas: 1 is the usual share, 2 twice as much. An area left out has 1. [] leaves it as it is",
        items: { type: "object", required: ["area", "share"], properties: { area: { type: "string" }, share: { type: "number" } } },
      },
      first: { type: "array", items: { type: "string" }, description: "slugs of items that go before all others; the whole list, which replaces the last one" },
      hold_new: { type: "boolean", description: "true: nothing new is begun until you say otherwise" },
      advice: {
        type: "object",
        description: "how all agents of one step are to work from now on; left out usually",
        required: ["step", "text", "measure"],
        properties: {
          step: { type: "string", enum: [...ADVISED] },
          area: { type: "string", description: "only for the agents of this area; '' for all" },
          text: { type: "string", description: "at most 400 characters, complete in itself; '' for no advice" },
          measure: { type: "string", enum: [...MEASURES], description: "what it is to lower: repairs of each item, or tokens or minutes of each agent of the step" },
        },
      },
      ...settingsOfAgents,
      drop_advice: { type: "array", items: { type: "integer" }, description: "numbers of advice you take back; [] usually" },
      items: { type: "array", items: itemSchema, description: "new items, at most three; [] usually" },
      areas: {
        type: "array",
        description: "parts of an area that get a lead of their own; [] usually",
        items: {
          type: "object",
          required: ["id", "name", "from", "items"],
          properties: {
            id: { type: "string", description: "letters, digits, dots or dashes" },
            name: { type: "string" },
            from: { type: "string", description: "the area it is taken out of" },
            items: { type: "array", items: { type: "string" }, description: "slugs of the items that go with it" },
          },
        },
      },
      words: { type: "array", description: "what a lead is to know or do; [] usually", items: { type: "object", required: ["area", "text"], properties: { area: { type: "string" }, text: { type: "string" } } } },
      briefs: briefsSchema,
    },
  };
  const deliverSchema = {
    type: "object",
    required: ["status", "summary", "merged", "failed"],
    properties: {
      status: { type: "string" },
      summary: { type: "string" },
      merged: { type: "array", items: { type: "string" }, description: "slugs merged (merge) or opened as PRs (pr)" },
      failed: { type: "array", items: { type: "string" } },
      reasons: {
        type: "array",
        items: { type: "object", required: ["slug", "why"], properties: { slug: { type: "string" }, why: { type: "string", description: "the conflict or the failing test, so that its author can fix it" } } },
        description: "one per failed slug",
      },
      head: { type: "string" },
      prs: { type: "array", items: { type: "string" }, description: "PR urls, when delivering as PRs" },
    },
  };
  const decisionSchema = (choices: readonly Decision["decision"][]) => ({
    type: "object",
    required: ["decision", "text"],
    properties: {
      decision: { type: "string", enum: [...choices] },
      text: { type: "string", description: "what is decided and why, complete in itself: whoever goes on with the item reads nothing else of yours" },
    },
  });
  const simpleSchema = {
    type: "object",
    required: ["status", "summary"],
    properties: { status: { type: "string" }, summary: { type: "string" }, branch: { type: "string" } },
  };
  const rulingsSchema = {
    type: "object",
    required: ["rulings"],
    properties: {
      rulings: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "decision", "text"],
          properties: {
            id: { type: "string", description: "the id of the matter, copied exactly" },
            decision: { type: "string", enum: ["go_on", "redo", "accept", "give_up"], description: "order, question and report: go_on or give_up; plan: go_on, redo or give_up; merge: accept, go_on (sent back) or give_up" },
            text: { type: "string" },
            theory: { type: "boolean", description: "order only" },
            touches: { type: "array", items: { type: "string" }, description: "order with theory=false only: the existing files it edits, as repository-relative paths" },
            waits_for: { type: "array", items: { type: "string" }, description: "order and plan only: slugs of the items that must be merged before this one; [] when none" },
            take: { type: "array", items: { type: "string" }, description: "report only: titles, copied exactly, of the faults the target branch has too that this item must repair as well; [] when none" },
            refused: {
              type: "array",
              description: "report only: the problems that are not repaired; [] when all are",
              items: { type: "object", required: ["title", "why"], properties: { title: { type: "string", description: "the title of the problem, copied exactly" }, why: { type: "string", description: "what shows that it is wrong or does not matter" } } },
            },
          },
        },
      },
      briefs: briefsSchema,
    },
  };
  const bookedSchema = {
    type: "object",
    required: ["status", "summary"],
    properties: { status: { type: "string" }, summary: { type: "string" }, briefs: briefsSchema },
  };

  return {
    backend: backendSchema,
    boot: bootSchema,
    evidence: evidenceSchema,
    item: itemSchema,
    census: censusSchema,
    research: researchSchema,
    stage: stageSchema,
    backendResult: backendResultSchema,
    verify: verifySchema,
    review: reviewSchema,
    recheck: recheckSchema,
    simplify: simplifySchema,
    optimize: optimizeSchema,
    merged: mergedSchema,
    culprits: culpritsSchema,
    steering: steeringSchema,
    opening: openingSchema,
    deliver: deliverSchema,
    decision: decisionSchema,
    simple: simpleSchema,
    booked: bookedSchema,
    rulings: rulingsSchema,
  };
}
