import { afterEach, describe, expect, it, rs } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { snapshot } from "../../packages/spur/src/discovery/source.ts";
import { Repository } from "../../packages/spur/src/core/repository.ts";
import { ComputeService, loadConfig, MemoryTable, Molq, type ComputeJob } from "../../packages/compute/src/index.ts";
import { runSeries } from "../../packages/spur/src/core/series.ts";
import { stages, type Pipeline } from "../../packages/spur/src/core/pipeline.ts";
import { DEFAULT_POLICY, digest } from "../../packages/spur/src/benchmark/gates.ts";
import { openStudy } from "../../packages/spur/src/benchmark/study.ts";
import { type Review, reviewLoop } from "../../packages/spur/src/core/review.ts";
import { type Publication, pullBody } from "../../packages/spur/src/delivery/github.ts";
import type { Deployment } from "../../packages/spur/src/core/config.ts";

const clean: string[] = [];
afterEach(() => {
  for (const root of clean.splice(0)) rmSync(root, { recursive: true, force: true });
});

function fixture() {
  const dir = mkdtempSync(join(tmpdir(), "spur-series-"));
  clean.push(dir);
  const checkout = join(dir, "repo"),
    labRoot = join(dir, "lab"),
    evaluator = join(dir, "kit");
  for (const d of [checkout, labRoot, evaluator]) mkdirSync(d);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: checkout, encoding: "utf8" }).trim();
  git("init", "-q", "-b", "dev");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Spur fixture");
  mkdirSync(join(checkout, "src"));
  writeFileSync(join(checkout, "src/main.cpp"), "int run() { return 1; }\n");
  mkdirSync(join(checkout, "benchmarks"));
  writeFileSync(join(checkout, "benchmarks/claim.cpp"), "do not show this private marker");
  git("add", ".");
  git("commit", "-qm", "Initial fixture");
  writeFileSync(join(checkout, "src/main.cpp"), "user change\n");
  git("add", "src/main.cpp");
  const staged = git("write-tree");
  const base = git("rev-parse", "HEAD");
  const d: Deployment = {
    checkout,
    labRoot,
    evaluator,
    branch: "dev",
    target: "team/repo",
    workloads: { public: "test workflow" },
    attempts: 2,
    tests: ["unit"],
    editable: ["src/"],
    publish: false,
    local: true,
    policy: { ...DEFAULT_POLICY, pairs: 7 },
  };
  const phases: string[] = [];
  const obs: { stage: string; baseline: string; head: string }[] = [];
  let optimized = false;
  let rejectFinal = false;
  const signal = new AbortController().signal;
  const open: typeof openStudy = async () => ({
    contract: "xyz",
    manifest: { workload: "public", environment: {}, oracle: "external", cases: [] },
    record: (stage) => ({ ref: stage, sha256: digest(stage), execution: "e01" }),
    close: () => {},
    profile: async (sha) => {
      obs.push({ stage: "profile", baseline: sha, head: sha });
      return "measured cost of run()";
    },
    measure: async (baseline, head, timing, stage) => {
      obs.push({ baseline, head, stage });
      const ok = !(rejectFinal && stage === "final");
      return {
        evidence: { ref: stage, sha256: digest(stage), execution: "e01" },
        verdict: {
          baseline,
          head,
          contract: "xyz",
          ok,
          reasons: ok ? [] : ["below threshold"],
          tests: [],
          rawTimes: timing ? {} : undefined,
          comparisons: [],
        },
      };
    },
  });
  const run = async (pipeline: Pipeline, registered = true) => {
    const value = await runSeries(
      {
        signal,
        runId: "test",
        log: () => {},
        phase: (s) => phases.push(s),
        decide: async ({ phase, prompt }) => {
          expect(prompt).not.toContain("private marker");
          if (phase === "Discovery")
            return {
              title: "gap",
              workload: "public",
              source: "src/main.cpp",
              quote: "int run()",
              oracle: "external",
              evidence: "public",
              risk: "floating point",
            };
          if (phase === "Research")
            return { files: ["src/main.cpp"], approach: "minimal", checks: "unit", risks: "low" };
          if (prompt.includes("Audit this proposed")) return { decision: "inspect", reason: "ok" };
          if (prompt.includes("Select the most relevant")) return { files: ["src/main.cpp"] };
          const isDev = phase === "Dev";
          const before = optimized ? "return 3;" : pipeline[0] === "dev" && !isDev ? "return 2;" : "return 1;";
          if (!isDev) optimized = true;
          return {
            title: phase,
            mechanism: "implementation",
            risks: "no API changes",
            edits: [
              {
                path: "src/main.cpp",
                before,
                after: isDev ? "return 2;" : before === "return 3;" ? "return 4;" : "return 3;",
              },
            ],
          };
        },
      },
      checkout,
      { goal: "exercise API", target: d.target, pipeline, review: false, publish: false, local: true },
      registered ? d : undefined,
      { sessionId: "s", open },
    );
    expect(git("write-tree")).toBe(staged);
    expect(git("rev-parse", "HEAD")).toBe(base);
    expect(readFileSync(join(checkout, "src/main.cpp"), "utf8")).toEqual("user change\n");
    return value;
  };
  return { run, phases, obs, d, git, base, optimized: () => optimized, reject: () => (rejectFinal = true) };
}

function install(f: ReturnType<typeof fixture>) {
  const program = join(f.d.evaluator, "evaluate");
  writeFileSync(
    program,
    `#!/usr/bin/env node
const fs=require("node:fs");
const req=JSON.parse(fs.readFileSync(process.argv[2],"utf-8"));
const tests=[{name:"unit",passed:1,failed:0,skipped:0}];
const manifest={workload:"public",environment:{hardware:"x",compiler:"x",threads:"x",flags:"x"},oracle:"external",cases:["a","b"].map((id,i)=>({id,role:i?"holdout":"primary",inputHash:id.repeat(64),oracleHash:"f".repeat(64),tolerances:{zero:0}}))};
const samples=(req.trials??[]).map(t=>({...t,ns:t.sha===req.baseline?100:90,errors:{zero:0}}));
fs.writeFileSync(process.argv[3],JSON.stringify({...req,manifest,samples,tests,profile:"measured"}));
`,
    { mode: 0o755 },
  );
  return program;
}

describe("shared discovery and strategy order", () => {
  it("dev then opt pins the verified feature as the performance baseline", async () => {
    const f = fixture();
    const result = await f.run(["dev", "opt"]);
    expect(result.status).toBe("verified");
    expect(f.phases).toEqual(stages(["dev", "opt"], false).map((s) => s.title));
    expect(f.obs.map((o) => o.stage)).toEqual(["dev-1", "profile", "opt-1", "final"]);
    const feature = f.obs[0]!.head;
    expect(feature).not.toBe(f.base);
    expect(f.obs.slice(1).every((o) => o.baseline === feature)).toBe(true);
    expect(f.git("show", "refs/tack/spur/test:src/main.cpp")).toContain("return 3;");
  });
  it("opt alone skips dev and dev alone does not fabricate a speedup", async () => {
    const opt = fixture();
    await opt.run(["opt"]);
    expect(opt.phases).not.toContain("Dev");
    expect(opt.obs.every((o) => o.baseline === opt.base)).toBe(true);
    const feature = fixture();
    await feature.run(["dev"]);
    expect(feature.optimized()).toBe(false);
    expect(feature.obs.map((o) => o.stage)).toEqual(["dev-1", "final"]);
  });
  it("profiles each accepted head and validates incremental and cumulative savings on the right bases", async () => {
    const f = fixture();
    f.d.maxAccepted = 2;
    expect((await f.run(["opt"])).status).toBe("verified");
    const [, first, secondProfile, second, final] = f.obs;
    expect(f.obs.map((o) => o.stage)).toEqual(["profile", "opt-1", "profile", "opt-2", "final"]);
    expect(first!.baseline).toBe(f.base);
    expect(secondProfile!.head).toBe(first!.head);
    expect(second!.baseline).toBe(first!.head);
    expect(final).toEqual({ stage: "final", baseline: f.base, head: second!.head });
    expect(f.git("rev-parse", second!.head + "^")).toBe(first!.head);
  });
  it("an unsuccessful final check cannot fall back to a prior success", async () => {
    const f = fixture();
    f.reject();
    expect((await f.run(["opt"])).status).toBe("blocked");
    expect(f.git("for-each-ref", "refs/tack/")).toBe("");
  });
  it("can select a source-backed gap without an installed evaluator", async () => {
    const f = fixture();
    expect((await f.run(["opt"], false)).status).toBe("needs_evaluator");
    expect(f.phases).toEqual(["Discovery", "Research", "Summary"]);
    expect(f.obs).toEqual([]);
  });

  it("restores only an interrupted opt attempt from the original session and verifies the exact commit again", async () => {
    const f = fixture();
    const signal = new AbortController().signal;
    const sessionId = "original";
    const runId = "00000000-0000-4000-8000-000000000000";
    const repo = new Repository(f.d, signal);
    install(f);
    const original = await openStudy(
      f.d,
      { sessionId, runId, local: true, signal, log: () => {} },
      "public",
      f.base,
      true,
    );
    const patch = {
      title: "simplify",
      mechanism: "same result",
      risks: "none",
      edits: [{ path: "src/main.cpp", before: "return 1;", after: "return 1 + 0;" }],
    };
    const head = await repo.propose(f.base, patch);
    original.record("discovery", {
      base: f.base,
      pipeline: ["opt"],
      gap: {
        title: "gap",
        workload: "public",
        source: "src/main.cpp",
        quote: "int run()",
        oracle: "external",
        evidence: "public",
        risk: "floating point",
      },
      research: { files: ["src/main.cpp"], approach: "minimal", checks: "unit", risks: "low" },
    });
    await original.profile(f.base);
    original.record("opt-1-proposal", { parent: f.base, proposed: head, patch, diff: await repo.diff(f.base, head) });
    const { evidence } = await original.measure(f.base, head, true, "opt-1");
    original.record("final-failed", {
      input: { baseline: f.base, head, contract: original.contract },
      error: "cancelled",
    });
    original.close("cancelled");
    let count = 0;
    const log: string[] = [];
    const phases: string[] = [];
    const resume = (id = sessionId, sha256 = evidence.sha256) =>
      runSeries(
        {
          decide: async () => {
            throw new Error("Should reuse the saved proposal");
          },
          log: (s) => log.push(s),
          phase: (s) => phases.push(s),
          runId: "new-" + ++count,
          signal,
        },
        f.d.checkout,
        {
          goal: "opt",
          target: f.d.target,
          pipeline: ["opt"],
          review: false,
          publish: false,
          local: true,
          resumeFrom: { runId, sha256 },
        },
        f.d,
        { sessionId: id },
      );
    const result = await resume();
    expect(result.status).toBe("verified");
    expect(f.git("rev-parse", "refs/tack/spur/new-1")).toBe(head);
    expect(log.filter((l) => l.includes("Independent measure"))).toHaveLength(1);
    expect(phases).toEqual(["Restore", "Verify", "Delivery", "Summary"]);
    await expect(resume("foreign")).rejects.toThrow(/original session/);
    await expect(resume(sessionId, "b".repeat(64))).rejects.toThrow(/measured candidate/);
    f.d.policy.pairs = 9;
    await expect(resume()).rejects.toThrow(/policy changed/);
    f.d.editable = ["src/other.cpp"];
    await expect(resume()).rejects.toThrow(/source scope/);
  });

  it("uses the real compute ledger with a stubbed molq and consumes only staged outputs", async () => {
    const f = fixture();
    install(f);
    const home = f.d.labRoot;
    const config = () => loadConfig({}, { TACK_HOME: home });
    const molq = new Molq(config, async (_, argv) => {
      if (argv[0] === "rpc") return { ok: true, result: { value: "demo" } };
      expect(argv.slice(0, 3)).toEqual(["job", "submit", "demo"]);
      const dir = join(argv[4]!, ".molq", "jobs", "demo-job");
      mkdirSync(dir, { recursive: true });
      const spec = JSON.parse(readFileSync(argv[6]!.slice(1), "utf8"));
      const [program, request, response] = spec.execution.units[0].command.argv;
      expect(spec.execution).not.toHaveProperty("container");
      expect(response).toBe("response.json");
      expect(JSON.parse(readFileSync(request, "utf8")).work).toBe(".");
      execFileSync(program, [request, response], { cwd: dir });
      if (stray) writeFileSync(join(f.d.checkout, "stray"), "x");
      return { ok: true, result: { ref: { run_id: "demo-job" }, snapshot: { state: "completed" } } };
    });
    let stray = false;
    const compute = new ComputeService({
      config,
      table: new MemoryTable<ComputeJob>(),
      molq,
      logger: { warn: () => {} },
    });
    f.d.remote = { cpus: 2 };
    const study = await openStudy(
      f.d,
      {
        sessionId: "remote",
        runId: "staged",
        local: false,
        signal: new AbortController().signal,
        log: () => {},
        compute,
      },
      "public",
      f.base,
      true,
    );
    try {
      expect((await study.measure(f.base, "b".repeat(40), true, "final")).verdict.ok).toBe(true);
      expect(compute.list({ sessionId: "remote" }).map((j) => j.plugin)).toEqual(["@tack/spur", "@tack/spur"]);
      stray = true;
      await expect(study.measure(f.base, "b".repeat(40), true, "final")).rejects.toThrow(/Checkout changed/);
    } finally {
      study.close("succeeded");
    }
  });

  it("waits for a job whose submission molq did not confirm, and takes its result once it did", async () => {
    const f = fixture();
    install(f);
    const config = () => loadConfig({ pollMs: 1000 }, { TACK_HOME: f.d.labRoot });
    const keys: string[] = [];
    const molq = new Molq(config, async (_, argv) => {
      if (argv[0] === "rpc") return { ok: true, result: { value: "demo" } };
      keys.push(argv.at(-1)!);
      if (keys.length === 1) return { ok: false, error: { message: "timed out", outcome: "unknown" } };
      const dir = join(argv[4]!, ".molq", "jobs", "late-job");
      mkdirSync(dir, { recursive: true });
      const [program, request, response] = JSON.parse(readFileSync(argv[6]!.slice(1), "utf8")).execution.units[0].command.argv;
      execFileSync(program, [request, response], { cwd: dir });
      return { ok: true, result: { ref: { run_id: "late-job" }, snapshot: { state: "completed" } } };
    });
    const compute = new ComputeService({ config, table: new MemoryTable<ComputeJob>(), molq, logger: { warn: () => {} } });
    f.d.remote = { cpus: 2 };
    const said: string[] = [];
    const runtime = { sessionId: "remote", runId: "late", local: false, signal: new AbortController().signal, log: (line: string) => void said.push(line), compute };
    await compute.start();
    try {
      const study = await openStudy(f.d, runtime, "public", f.base, true);
      study.close("succeeded");
      expect(study.manifest.workload).toBe("public");
    } finally {
      compute.stop();
    }
    // The same request, asked again: no second job.
    expect(keys).toHaveLength(2);
    expect(new Set(keys).size).toBe(1);
    expect(compute.list()).toMatchObject([{ state: "completed", ref: { run_id: "late-job" } }]);
    expect(said.some((line) => line.includes("not confirmed by molq yet"))).toBe(true);
  });

  it("runs an installed adapter and records real files, detecting changes between operations", async () => {
    const f = fixture();
    const program = install(f);
    const study = await openStudy(
      f.d,
      { sessionId: "fixture", runId: "integration", local: true, signal: new AbortController().signal, log: () => {} },
      "public",
      f.base,
      true,
    );
    try {
      expect(await study.profile(f.base)).toBe("measured");
      const head = "d".repeat(40);
      const measured = await study.measure(f.base, head, true, "test");
      expect(measured.evidence.ref).toMatch(/^molab:asset/);
      const data = {
        base: f.base,
        manifest: study.manifest,
        head,
        patches: [
          {
            title: "title",
            mechanism: "specialize f<Roots>",
            risks: "Unmeasured. No builds or tests were run. @someone",
            edits: [],
          },
        ],
        runId: "x",
        measured,
        policy: f.d.policy,
      };
      const body = pullBody({ ...data, compatibility: "More generated code." });
      expect(body).toContain("10.00%");
      expect(body).toContain("More generated code.");
      expect(body).toContain("f&lt;Roots&gt;");
      expect(body).not.toMatch(/Unmeasured|No builds|@someone/);
      expect(() => pullBody({ ...data, head: "old" })).toThrow(/unverified/);
      writeFileSync(program, "changed");
      await expect(study.measure(f.base, head, true, "again")).rejects.toThrow(/changed/);
    } finally {
      study.close("succeeded");
    }
  });
});

const problem = { path: "f", line: 1, severity: "blocking" as const, message: "address this" };
const review = (head_sha: string, more: Partial<Review> = {}): Review => ({ head_sha, summary: "issue", verdict: "changes_requested", findings: [problem], ...more });
const nothing = { verdict: "clean" as const, findings: [] };

describe("Rein's review of a verified commit", () => {
  /** A run of the opt pipeline whose reviewer answers with `reviewer`; what happened, in order. */
  async function run(deliver: "local" | "pr", reviewer: (head: string, round: number) => Review) {
    const f = fixture();
    f.d.publish = true;
    install(f);
    const events: string[] = [];
    const prompts: string[] = [];
    const pin = rs.spyOn(Repository.prototype, "pin").mockResolvedValue(snapshot(f.d.checkout));
    const published: Publication[] = [];
    let drafts = 0;
    let rounds = 0;
    try {
      const result = await runSeries(
        {
          signal: new AbortController().signal,
          runId: "pipeline",
          phase: () => {},
          log: (msg) => {
            if (msg.startsWith("Independent measure")) events.push("measure");
          },
          decide: async ({ phase, prompt, by }) => {
            expect(by).toBe(phase === "Review" ? "rein" : undefined);
            if (phase === "Discovery") return { title: "gap", workload: "public", source: "src/main.cpp", quote: "int run()", oracle: "external", evidence: "public", risk: "limited" };
            if (phase === "Research") return { files: ["src/main.cpp"], approach: "minimal", checks: "unit", risks: "low" };
            if (phase === "Review") {
              events.push("review");
              prompts.push(prompt);
              const head = /^REVIEW commit (\w+) of the repository (\S+), compared with (\w+)\./.exec(prompt)!;
              expect(head.slice(2)).toEqual([f.d.checkout, f.base]);
              return reviewer(head[1]!, ++rounds);
            }
            if (prompt.includes("specific compatibility")) return { compatibility: "No changes to callers." };
            if (prompt.includes("Audit this proposed")) return { decision: "inspect", reason: "ok" };
            if (prompt.includes("Select the most relevant")) return { files: ["src/main.cpp"] };
            if (phase === "Revise") {
              events.push("revise");
              expect(prompt).toContain("address this");
              expect(prompt).toContain("int run() { return 1 + 0; }");
              return { title: "address feedback", mechanism: "use the constant", risks: "none", edits: [{ path: "src/main.cpp", before: ++drafts === 1 ? "missing" : "return 1 + 0;", after: "return (1);" }] };
            }
            return { title: "opt", mechanism: "constant expression", risks: "unmeasured", edits: [{ path: "src/main.cpp", before: "return 1;", after: "return 1 + 0;" }] };
          },
        },
        f.d.checkout,
        { goal: "improve run", pipeline: ["opt"], target: f.d.target, publish: deliver === "pr", review: true, local: true },
        f.d,
        {
          sessionId: "s",
          delivery: {
            publish: async (data) => {
              events.push("open");
              published.push(data);
              return { repo: "team/repo", number: 7, url: "pr", headSha: data.head, branch: "branch" };
            },
          },
        },
      );
      return { result: result as typeof result & { head: string; reviews: Review[]; ref: string }, events, prompts, published, f };
    } finally {
      pin.mockRestore();
    }
  }

  it("comes before the delivery, and only the verified change that answers it is delivered", async () => {
    const { result, events, prompts, published, f } = await run("pr", (head, round) => review(head, round === 1 ? {} : nothing));
    expect(result).toMatchObject({ status: "pr_open", pull: { number: 7, headSha: result.head } });
    expect(events).toEqual(["measure", "measure", "review", "revise", "revise", "measure", "review", "open"]);
    expect(result.reviews.map((r) => r.verdict)).toEqual(["changes_requested", "clean"]);
    expect(f.git("rev-parse", result.head + "^")).toBe(result.reviews[0]!.head_sha);
    expect(f.git("rev-parse", "refs/tack/spur/pipeline")).toBe(result.head);
    expect(prompts[0]).toContain("+int run() { return 1 + 0; }");
    expect(prompts[0]).not.toContain("EARLIER REVIEWS");
    expect(prompts[1]).toContain("EARLIER REVIEWS");
    expect(published).toHaveLength(1);
    expect(published[0]!.measured.verdict).toMatchObject({ head: result.head, baseline: f.base });
    expect(pullBody(published[0]!)).not.toContain("unmeasured");
  });

  it("needs no pull request, and holds back what a person has to decide", async () => {
    const local = await run("local", (head) => review(head, nothing));
    expect(local.result).toMatchObject({ status: "verified", ref: "refs/tack/spur/pipeline", reviews: [{ verdict: "clean" }] });
    const held = await run("pr", (head) => review(head, { verdict: "needs_human", summary: "Which convention?", findings: [] }));
    expect(held.result).toMatchObject({ status: "needs_human", reason: "Which convention?", ref: "refs/tack/spur/pipeline" });
    expect(held.events).not.toContain("open");
  });

  it("counts only for the commit it names and when it agrees with itself, and changes the commit three times at most", async () => {
    const loop = async (ask: (head: string) => Review, next = (round: number): string | undefined => "head" + round) => {
      let rounds = 0;
      const done = await reviewLoop("head", async (head) => ask(head), async (_review, round) => (rounds++, next(round)));
      return { ...done, rounds };
    };
    expect(await loop(() => review("another"))).toMatchObject({ clean: false, rounds: 0, reviews: [] });
    expect(await loop((head) => review(head, { verdict: "clean" }))).toMatchObject({ clean: false, rounds: 0 });
    expect(await loop((head) => review(head, { findings: [] }))).toMatchObject({ clean: false, rounds: 0 });
    expect(await loop((head) => review(head, { verdict: "clean", findings: [{ ...problem, severity: "suggestion" }] }))).toMatchObject({ clean: true, rounds: 0 });
    expect(await loop((head) => review(head, head === "head" ? {} : nothing))).toMatchObject({ clean: true, rounds: 1 });
    expect(await loop((head) => review(head), () => undefined)).toMatchObject({ clean: false, rounds: 1 });
    const always = await loop((head) => review(head));
    expect(always).toMatchObject({ clean: false, rounds: 3, reason: expect.stringContaining("3 rounds") });
    expect(always.reviews).toHaveLength(4);
  });
});

describe("extension registration", () => {
  it("allows host extensions only for the strategy they implement", async () => {
    const { Extensions } = await import("../../packages/spur/src/core/extensions.ts");
    const registry = new Extensions();
    const custom = { name: "opt" as const, propose: async () => ({ edits: [], title: "", mechanism: "", risks: "" }) };
    const unregister = registry.registerStrategy("custom", custom);
    expect(registry.resolve({ opt: "custom" }).strategies.opt).toBe(custom);
    expect(() => registry.resolve({ dev: "custom" })).toThrow();
    expect(() => registry.registerStrategy("custom", custom)).toThrow();
    unregister();
    expect(() => registry.resolve({ opt: "custom" })).toThrow();
  });
  it("projects host stages and skipped revision separately from agent calls", async () => {
    const { runProgress } = await import("../../packages/spur/src/progress.ts");
    const phases = stages(["opt"], true);
    const lines = phases
      .filter((p) => p.title !== "Revise")
      .map((p) => ({ kind: "phase" as const, text: p.title, at: "2026-12-16T00:00:00Z" }));
    const progress = runProgress({ phases, lines, status: "completed", agents: [], saved: { provider: "codex", sessionId: "s", cwd: "/w", args: { pipeline: ["opt"] } } });
    expect(progress.phases.find((p) => p.phase === "Verify")?.status).toBe("completed");
    expect(progress.phases.find((p) => p.phase === "Revise")?.status).toBe("skipped");
    expect(progress.phases.map((p) => p.phase)).not.toContain("Dev");
  });
});
