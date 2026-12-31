/** What each agent has to answer, in the JSON Schema subset the engine accepts. */

import { SETTABLE } from "../core/effort.js";
import { ADVISED, ALL, MEASURES } from "./tuning.js";

export type Schemas = ReturnType<typeof schemas>;

export function schemas(areas: readonly { id: string; name: string }[], change = false) {
  const evidenceSchema = {
    type: "array",
    description: "how you used what is new to a user, once for each backend that runs; else []",
    items: {
      type: "object",
      required: ["backend", "entry_point", "public", "command", "state", "path"],
      properties: {
        backend: { type: "string" },
        entry_point: { type: "string" },
        public: { type: "boolean", description: "false for an internal or test-only way in" },
        command: { type: "string" },
        state: { type: "string", description: "what came out" },
        path: { type: "string", description: "the file with the output" },
      },
    },
  };
  const problemsSchema = {
    type: "array",
    items: {
      type: "object",
      required: ["title", "kind", "where", "evidence", "expected"],
      properties: {
        title: { type: "string", description: "short; the same one while the problem is there" },
        kind: { type: "string", enum: ["acceptance", "broken"] },
        where: { type: "string", description: "file:line" },
        evidence: { type: "string" },
        expected: { type: "string" },
      },
    },
  };
  const itemSchema = {
    type: "object",
    required: ["slug", "kind", "title", "acceptance", "after", ...(areas.length ? ["area"] : [])],
    properties: {
      ...(areas.length ? { area: { type: "string", enum: areas.map(({ id }) => id) } } : {}),
      slug: { type: "string", description: "kebab-case, the same one in every census" },
      kind: { type: "string", enum: ["capability", "backend", "perf", "refactor", "tooling"], description: "refactor: only for an entry of the ledger" },
      title: { type: "string" },
      rationale: { type: "string" },
      oracle_ref: { type: "string", description: "what in the oracle defines it, and where the numbers to compare with come from" },
      files: { type: "string", description: "where to begin: each path with the function or line that matters and what is there, an example of how it is done here, and the test file it belongs in" },
      backends: { type: "array", items: { type: "string" } },
      entry_point: { type: "string", description: "how a user reaches it" },
      shared_cause: { type: "string" },
      closes: { type: "array", items: { type: "string" }, description: "ids of the other gaps it closes" },
      irreversible: { type: "string", description: "what a git revert would not undo; '' when nothing" },
      acceptance: { type: "string", description: "how one sees that it is right" },
      benchmark: { type: "string", description: "only where a speed is asked for: the smallest input that answers it, and the command" },
      continue_branch: { type: "string", description: "the branch of unfinished work" },
      continue_why: { type: "string", description: "where that stopped" },
      touches: { type: "array", items: { type: "string" }, description: "existing files it edits, as paths in the repository" },
      after: { type: "array", items: { type: "string" }, description: "slugs of items that bring what it builds on and the tree lacks; [] when you looked and all is there" },
    },
  };
  const questionSchema = {
    type: "object",
    required: ["stuck", "options", "prefers"],
    description: "only when blocked: what you cannot settle; your lead answers",
    properties: {
      stuck: { type: "string", description: "what stops you, complete in itself" },
      options: { type: "string" },
      prefers: { type: "string", description: "the one you would take, and why" },
    },
  };
  const briefsSchema = {
    type: "array",
    description: "changes to area briefs; [] when none. A part you give replaces the old one, so carry over what is right; at most 1500 characters each",
    items: {
      type: "object",
      required: ["area"],
      properties: {
        area: { type: "string" },
        code: { type: "string", description: "which file holds what, and how they hang together" },
        oracle: { type: "string", description: "where the oracle has it" },
        commands: { type: "string", description: "the quickest build and test" },
        conventions: { type: "string", description: "how things are done here, and decisions that hold" },
        pitfalls: { type: "string", description: "what cost time or was tried in vain" },
      },
    },
  };
  const censusSchema = {
    type: "object",
    required: ["gaps_remaining", "items", "summary"],
    properties: { gaps_remaining: { type: "integer" }, items: { type: "array", items: itemSchema }, summary: { type: "string" }, briefs: briefsSchema },
  };
  const waitsForSchema = {
    type: "array",
    items: { type: "string" },
    description: 'only when not green: slugs of the items that must be merged first, or "owner" for a decision that is not yours',
  };
  const timesOf = (oracle: string) => ({
    t_oracle_s: { type: "number", description: oracle },
    oracle_threads: { type: "integer", description: "threads that really computed in it" },
  });
  const backendResults = (timed: boolean) => ({
    type: "array",
    items: {
      type: "object",
      required: ["backend", "built", "ran", ...(timed ? ["threads"] : [])],
      properties: {
        backend: { type: "string" },
        built: { type: "boolean" },
        ran: { type: "boolean", description: "on a device" },
        tests_ok: { type: "boolean" },
        accuracy_ok: { type: "boolean", description: "true where nothing is computed" },
        max_error: { type: "string" },
        ...(timed && {
          t_s: { type: "number", description: "wall time on the benchmark" },
          threads: { type: "integer", description: "CPU threads that really computed in it, over all processes; 0 when untimed" },
          t_before_s: { type: "number", description: "perf items: the same on the target branch" },
        }),
      },
    },
  });
  /** What a job used, for ./pareto.ts. */
  const resourceLogsSchema = {
    type: "array",
    items: {
      type: "object",
      properties: {
        task_class: { type: "string", enum: ["build", "test", "bench", "verify"] },
        backend: { type: "string" },
        cluster: { type: "string" },
        job_ref: { type: "string" },
        cpus: { type: "integer" },
        memory_gib: { type: "number" },
        gpus: { type: "integer" },
        time_limit_seconds: { type: "integer" },
        queue_s: { type: "number" },
        run_s: { type: "number" },
        peak_rss_gib: { type: "number" },
        outcome: { type: "string", enum: ["ok", "oom", "timeout", "gpu_idle", "failed"] },
        raw_log_excerpt: { type: "string" },
      },
    },
  };
  /** `timed`: a speed is asked for; `jobs`: work may run as molq jobs. */
  interface Kind { timed: boolean; jobs: boolean }
  const stageSchema = ({ timed, jobs }: Kind) => ({
    type: "object",
    required: ["status", "summary"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string", description: "what you did and left, in a few sentences" },
      worktree_path: { type: "string" },
      branch: { type: "string" },
      head_sha: { type: "string" },
      test_commands: { type: "string", description: "the exact commands you ran" },
      handover: {
        type: "string",
        description: "what the next one would have to find out again: the places that matter as path:line with what is there, who calls what you changed, the quickest test, what you looked up and decided, and why. Facts, at most 2000 characters, whole again after a repair",
      },
      ...(timed && { backends: backendResults(true), ...timesOf("the oracle on the same benchmark, if you timed it") }),
      waits_for: waitsForSchema,
      question: questionSchema,
      ...(jobs && { resource_logs: resourceLogsSchema }),
    },
  });
  const reviewSchema = ({ timed, jobs }: Kind) => ({
    type: "object",
    required: ["status", "summary", "test_commands", "backends", "problems", "suggestions"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"], description: "blocked: you could not look" },
      summary: { type: "string", description: "your judgement in one or two sentences, for the lead" },
      test_commands: { type: "string" },
      head_sha: { type: "string", description: "the commit you looked at" },
      backends: backendResults(timed),
      evidence: evidenceSchema,
      problems: problemsSchema,
      suggestions: {
        type: "array",
        items: {
          type: "object",
          required: ["title", "where", "change"],
          properties: {
            title: { type: "string" },
            where: { type: "string" },
            change: { type: "string" },
            fault: { type: "boolean", description: "a fault the target branch has already" },
          },
        },
      },
      irreversible: { type: "string", description: "what a git revert of the branch would not undo; '' when nothing" },
      ...(timed && { ...timesOf("the oracle on the same benchmark"), no_oracle_time: { type: "string", description: "only when the oracle cannot run this at all: what it lacks, and how you made sure" } }),
      waits_for: waitsForSchema,
      question: questionSchema,
      ...(jobs && { resource_logs: resourceLogsSchema }),
    },
  });
  const mergedSchema = {
    type: "object",
    required: ["status", "summary", "rerun", "why"],
    properties: {
      status: { type: "string", enum: ["green", "red", "blocked"] },
      summary: { type: "string" },
      rerun: { type: "string", enum: ["nothing", "quick", "affected", "all"] },
      why: { type: "string", description: "one sentence: what makes that enough" },
      elsewhere: { type: "boolean", description: "the check fails in the same way on the target branch alone" },
      head_sha: { type: "string" },
    },
  };
  const culpritsSchema = {
    type: "object",
    required: ["cause", "summary", "culprits"],
    properties: {
      cause: { type: "string", enum: ["branches", "machine", "older"], description: "branches: merged ones broke it; machine: the code is right and the run was not (disk, a killed job, load: the test passes when repeated); older: it failed before any of them" },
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
            decision: { type: "string", enum: ["go_on", "accept", "give_up"], description: "claim and question: go_on or give_up; stuck and merge: accept, go_on or give_up" },
            text: { type: "string" },
            study: { type: "string", description: "claim only: what has to be looked up before it is written; '' when nothing has" },
            effort: { type: "string", enum: [...SETTABLE], description: "claim only: how hard its worker and its reviewer think" },
          },
        },
      },
      briefs: briefsSchema,
    },
  };
  return {
    census: censusSchema,
    stage: stageSchema,
    review: reviewSchema,
    merged: mergedSchema,
    culprits: culpritsSchema,
    steering: steeringSchema,
    opening: openingSchema,
    deliver: deliverSchema,
    rulings: rulingsSchema,
  };
}
