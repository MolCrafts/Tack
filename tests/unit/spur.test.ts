/**
 * The spur loop with every agent stubbed: which steps run, which gates
 * pass, how places are given, and what the run returns. Carrying a run on is
 * in spur-resume.test.ts.
 */
import { existsSync } from "node:fs";
import { describe, expect, it } from "@rstest/core";
import { workerPrompt } from "../../packages/spur/src/core/prompt.ts";
import { drive, happy, ITEM, NO_GIT, type Reply, REVIEWED, runSpur, settingsOf } from "../spur-loop.ts";

describe("spur workflow", () => {
  it("several clusters: each item keeps to one, and all of them are cleaned up", () => {
    const { running: law, clusters, compute } = settingsOf({ compute: { clusters: ["gpu-1", "gpu-2", "gpu-1"] } });
    expect(clusters).toEqual(["gpu-1", "gpu-2"]);
    expect(compute.cluster).toBe("gpu-1");
    expect(law).toContain("job submit <cluster> ");
    expect(law).toContain(`c=(gpu-1 gpu-2); echo "\${c[$(printf %s '<slug>' | cksum | cut -d' ' -f1) % 2]}"`);
    expect(settingsOf({ compute: { cluster: "gpu-1" } }).running).toContain("job submit gpu-1 ");
    // Built on a machine of its own, an item is tied to no GPU: its jobs go where the fewest wait.
    expect(settingsOf({ compute: { local: true, clusters: ["gpu-1", "gpu-2"] }, build_slots: { cluster: "builder" } }).running).toContain("<cluster> is the one with the fewest jobs at that moment: for c in gpu-1 gpu-2;");
  });

  it("keeps all compute off this host by default, CPU included; compute.local lets a local device run", async () => {
    const asked: string[] = [];
    const devices = async (name: string) => (asked.push(name), { device: name === "cpu", toolchain: name === "cpu" });
    const args = { target: "Atomiverse", oracle: "PySCF", backends: ["cpu", "cuda"] };
    const remote = await runSpur(args, happy(), { devices });
    expect(asked).toEqual([]);
    for (const { prompt } of remote.calls) expect(prompt).toContain("NO LOCAL COMPUTE");
    expect(remote.value).toMatchObject({ backends: [{ name: "cpu", where: "remote" }, { name: "cuda", where: "remote" }], compute: { cluster: "lavas" } });
    const local = await runSpur({ ...args, compute: { local: true } }, happy(), { devices });
    expect(local.calls[0]!.prompt).not.toContain("NO LOCAL COMPUTE");
    expect(local.calls.find(({ label }) => label === "impl-df-mp2")!.prompt).toContain("It has to run on cuda (as a molq job) too");
    expect(local.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }, { name: "cuda", where: "remote" }] });
  });

  it("looks for the backends of this machine by program, and stops before any agent when a requested one is missing", async () => {
    const devices = async (name: string) => ({ device: name === "cpu", toolchain: name !== "hip" });
    const here = { compute: { enabled: false, local: true } };
    const missing = await runSpur({ ...here, backends: ["cpu", "hip"] }, happy(), { devices });
    expect(missing.value).toEqual({ status: "blocked", summary: "requested backends are not usable here: hip (no device, no toolchain and no cluster)" });
    expect(missing.labels).toEqual([]);
    const built = await runSpur({ ...here, backends: ["cpu", "cuda"], deliver: "pr", max_waves: 1 }, happy({ review: () => ({ ...REVIEWED, backends: [REVIEWED.backends[0], { backend: "cuda", built: true, ran: false }] }) }), { devices });
    expect(built.value).toMatchObject({ backends: [{ name: "cpu", where: "local" }, { name: "cuda", where: "build-only" }], compute: null, landed: ["df-mp2"] });
    expect(built.calls.find(({ label }) => label === "impl-df-mp2")!.prompt).toContain("cuda (no device: compile and link only, and say it is untested)");
    for (const { prompt } of built.calls) expect(prompt).not.toContain("job submit");
    expect(built.calls.find(({ label }) => label === "deliver-w1")!.prompt).toContain("OPEN PULL REQUESTS");
  });

  it("takes a gap to its merge and stops when none remain; its jobs are molq's, with their script inside the spec", async () => {
    const run = await runSpur({ target: "Atomiverse", oracle: "PySCF", backends: ["cpu", "cuda"] }, happy());
    expect(run.labels).toEqual(["census-w1", "lead-atomiverse-1", "impl-df-mp2", "review-df-mp2", "lead-atomiverse-2", "deliver-w1", "census-w2"]);
    expect(run.value).toMatchObject({ status: "no_gaps", landed: ["df-mp2"], blocked: [] });
    const { prompt } = run.calls.find(({ label }) => label === "impl-df-mp2")!;
    expect(prompt).toContain("molq job submit lavas --project-root <repo>/.tack --request-key spur-<slug>-<backend>-<step> --spec @- <<'EOF'");
    const spec = JSON.parse(prompt.split("--spec @- <<'EOF'\n")[1]!.split("\nEOF")[0]!) as { execution: Record<string, unknown>; resources: Record<string, unknown> };
    expect(spec.resources.accelerators).toEqual([{ kind: "gpu", quantity: 1, scope: "per_node" }]);
    expect(spec.execution).toEqual({ env: {}, cwd: "<worktree>", units: [{ id: "main", command: { kind: "argv", argv: ["bash", "-c", "<script>"] } }] });
    expect(prompt).toContain("job logs --ref");
    for (const one of run.calls) expect(one.prompt).not.toMatch(/tack compute|spur slot|run\.sh|<image>|digest-pinned/);
    expect(prompt).toContain("builds, environments and scratch go in /tmp/tack-work/atomiverse-0a1b2c3d/<slug>/");
    expect(prompt).toContain("REMOTE BACKENDS (molq jobs): cpu, cuda");
    expect(prompt).toContain("The oracle fixes the result and the tolerance, not the method");
    expect(run.calls.filter((c) => c.opts.readOnly).map((c) => c.label)).toEqual(["lead-atomiverse-1", "lead-atomiverse-2"]);
    expect(run.calls.filter((c) => c.opts.worktree).map((c) => c.label)).toEqual(["impl-df-mp2"]);
  });

  /** What a review reports when the oracle takes a second, and each backend this long. */
  const times = (cpu: number, cuda?: number, more: object = {}) => ({
    ...REVIEWED, t_oracle_s: 1, ...more,
    backends: [{ ...REVIEWED.backends[0], t_s: cpu }, cuda === undefined ? { backend: "cuda", built: true, ran: false } : { ...REVIEWED.backends[1], t_s: cuda }],
  });
  const gate = async (args: Record<string, unknown>, review: object, item: object = ITEM, impl: object = {}) => {
    const run = await runSpur({ oracle: "PySCF", backends: ["cpu", "cuda"], max_waves: 1, max_item_attempts: 1, max_repair_rounds: 0, ...args }, happy({ review: () => review, impl: () => ({ status: "green", summary: "", worktree_path: "/w/df", branch: "spur/df-mp2", ...impl }) }, [item as typeof ITEM]));
    return { run, landed: run.value.landed, why: run.value.blocked[0]?.why, logs: run.logs.join("\n") };
  };

  it("holds a new capability or backend to the oracle's speed, and a GPU to that of the CPU", async () => {
    const speed = { min_oracle_speedup: 1.5 };
    expect((await gate(speed, times(20, 5))).why).toMatch(/cpu 20\.00x slower than oracle/);
    expect((await gate(speed, times(0.8, 0.4))).why).toMatch(/cpu 1\.25x faster than oracle.*needs cpu 1\.5x, cuda 1\.5x faster than oracle/);
    expect((await gate(speed, times(0.5, 0.25))).logs).toContain("cpu 2.00x faster than oracle, cuda 2.00x faster than cpu");
    expect((await gate(speed, times(20, 0.5), { ...ITEM, kind: "backend" })).why).toMatch(/cpu 20\.00x slower than oracle/);
    expect((await gate(speed, times(0.5, 3))).why).toMatch(/cuda below 2x faster than cpu/);
    expect((await gate({}, times(1, 0.4, { t_oracle_s: undefined }))).why).toMatch(/no CPU timing against the oracle/);
    // Where the oracle cannot run it at all, only that comparison falls away.
    const blind = { t_oracle_s: undefined, no_oracle_time: "it has no CUDA polarization" };
    expect((await gate({}, times(1, 0.4, blind))).logs).toContain("not compared with the oracle: it has no CUDA polarization");
    expect((await gate({}, times(1, 3, blind))).why).toMatch(/cuda below 2x faster than cpu/);
    // A backend that ran and was not timed does not pass.
    expect((await gate({ min_oracle_speedup: { cpu: 1.2, cuda: 5 } }, { ...times(0.5), backends: [{ ...REVIEWED.backends[0], t_s: 0.5 }, { ...REVIEWED.backends[1], t_s: undefined }] })).why).toContain("no cuda timing");
    expect((await gate({}, times(0.5, 0.1, { oracle_threads: 1 }))).why).toMatch(/cpu ran on 8 threads, the oracle on 1/);
  });

  it("takes the oracle speedup as numbers, per backend, 1.2x by default, and holds nobody to one without a reference", async () => {
    expect((await gate({}, times(1 / 1.25, 0.1))).landed).toEqual(["df-mp2"]);
    expect((await gate({}, times(1 / 1.1, 0.1))).why).toMatch(/needs cpu 1\.2x, cuda 1\.2x faster than oracle/);
    expect((await gate({ min_oracle_speedup: 1 }, times(1, 0.5))).landed).toEqual(["df-mp2"]);
    const own = { min_oracle_speedup: { cpu: 1.2, cuda: 5 } };
    expect((await gate(own, times(0.5, 0.25))).why).toMatch(/cuda 4\.00x faster than oracle \(needs cpu 1\.2x, cuda 5x faster than oracle\)/);
    expect((await gate(own, times(0.5, 0.1))).landed).toEqual(["df-mp2"]);
    expect((await gate({ min_oracle_speedup: { default: 2 } }, times(0.6, 0.1))).landed).toEqual([]);
    expect((await gate({ gpu_min_speedup: 1.2 }, times(0.5, 0.4))).landed).toEqual(["df-mp2"]);
    for (const none of [{ require_perf: false }, { oracle: undefined }]) expect((await gate(none, times(5, 4))).landed).toEqual(["df-mp2"]);
    expect((await gate({ require_perf: false, gpu_min_speedup: 2 }, times(0.5, 0.4))).why).toMatch(/cuda below 2x faster than cpu/);
  });

  it("does not merge wrong numbers, nor a backend whose public entry point nobody used", async () => {
    const off = await gate({ require_perf: false }, { ...REVIEWED, status: "red", tests_ok: false, problems: [{ title: "cuda off by 3e-5", kind: "acceptance", where: "mp2.cu:7", evidence: "printed -0.20403", expected: "-0.20406" }] });
    expect(off.why).toBe("a test or a number is wrong: sound; [acceptance] cuda off by 3e-5 (mp2.cu:7): printed -0.20403");
    const unbuilt = await gate({ require_perf: false }, { ...REVIEWED, backends: [{ backend: "cuda", built: false, ran: false }] });
    expect(unbuilt.why).toBe("cuda did not build");
    const internal = await gate({ require_perf: false }, REVIEWED, ITEM, { evidence: [drive("cpu"), drive("cuda", false)] });
    expect(internal.run.labels).not.toContain("deliver-w1");
    expect(internal.landed).toEqual([]);
  });

  it("goes on with an item on its kept branch and in its worktree, up to max_item_attempts", async () => {
    const run = await runSpur({ max_waves: 1, max_item_attempts: 2 }, (prompt, label) => {
      const base = happy({ census: () => ({ gaps_remaining: 1, items: [ITEM], summary: "" }), review: () => ({ ...REVIEWED, status: "red", summary: "cuda NaN" }) });
      return label.startsWith("lead-") && prompt.includes("(stuck)") ? { rulings: [{ id: /MATTER (\S+)/.exec(prompt)![1], decision: "go_on", text: "use the stable recursion" }] } : base(prompt, label);
    });
    const [first, second] = run.calls.filter(({ label }) => label === "impl-df-mp2");
    expect(first!.opts.worktree).toBe(true);
    expect(second!.opts.worktree).toBe(false);
    expect(second!.prompt).toContain("GO ON WITH df-mp2 on its branch spur/df-mp2, in its worktree /w/df");
    expect(second!.prompt).toMatch(/The last attempt stopped at: .*cuda NaN \(after 2 repair rounds\)\. ITS LEAD: use the stable recursion/);
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(2);
    expect(run.value.blocked).toMatchObject([{ slug: "df-mp2", why: expect.stringContaining("cuda NaN") }]);
    expect(JSON.parse(JSON.stringify(run.value))).toEqual(run.value);
  });

  it("sets an item aside while it waits for another, without using up its attempts, and goes on when that is merged", async () => {
    let tries = 0;
    let census = 0;
    const base = happy({
      deliver: (prompt) => ({ status: "ok", summary: "", merged: ["gw", "solver"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }),
      census: () => ({ gaps_remaining: 3, summary: "", items: [{ ...ITEM, slug: (census += 1) === 1 ? "gw" : "solver" }] }),
    });
    const run = await runSpur({ max_waves: 9, max_item_attempts: 1 }, (prompt, label) => {
      const at = { branch: `spur/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` };
      if (label === "impl-gw" && (tries += 1) === 1) return { status: "blocked", summary: "needs the device loop", waits_for: ["solver"], ...at };
      return label.startsWith("impl-") ? { ...(base(prompt, label) as object), ...at } : base(prompt, label);
    });
    expect(run.logs).toContain("gw: set aside until solver: implement: needs the device loop");
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("solver (gw waits for it)");
    expect(run.logs).toContain("gw: goes on, solver merged");
    expect(run.value.landed).toEqual(["solver", "gw"]);
  });

  it("continues unfinished work from an earlier run that the census returns with continue_branch", async () => {
    const run = await runSpur({ max_waves: 1 }, happy({}, [{ ...ITEM, continue_branch: "spur/old", continue_why: "SiC deck missing" } as typeof ITEM]));
    const { prompt } = run.calls.find((c) => c.label === "impl-df-mp2")!;
    expect(prompt).toContain("GO ON WITH df-mp2 on its branch spur/old");
    expect(prompt).toContain("git worktree add <repo>/.tack/worktrees/df-mp2 spur/old");
    expect(prompt).not.toContain("worktree add -b");
    expect(prompt).toContain("The last attempt stopped at: SiC deck missing");
    expect(run.value).toMatchObject({ landed: ["df-mp2"] });
  });

  it("stops on a stalled census", async () => {
    const stalled = await runSpur({ stall_waves: 2 }, happy({ census: () => ({ gaps_remaining: 3, items: [], summary: "" }) }));
    expect(stalled.value).toMatchObject({ status: "census_stalled", waves: 2 });
  });

  it("gives an item the rounds of repair the run names, two when it names none", async () => {
    const RED = { ...REVIEWED, status: "red", summary: "cuda NaN" };
    const rounds = async (args: object) => (await runSpur({ max_waves: 1, max_item_attempts: 1, ...args }, happy({ review: () => RED }))).labels.filter((label) => label.startsWith("repair-")).length;
    expect([await rounds({ max_repair_rounds: 0 }), await rounds({}), await rounds({ max_repair_rounds: 3 })]).toEqual([0, 2, 3]);
    let n = 0;
    const run = await runSpur({ max_waves: 1 }, happy({ review: () => ((n += 1) === 1 ? RED : REVIEWED) }));
    expect(run.value).toMatchObject({ landed: ["df-mp2"], audit: [{ slug: "df-mp2", repairs: 1 }] });
  });

  it("groups gaps with one cause into one item, and reads feedback as data", async () => {
    const census = [
      { ...ITEM, shared_cause: "no-3c-eri", closes: ["gap-7"] },
      { ...ITEM, slug: "rpa", title: "RPA", acceptance: "RPA within 1e-7", shared_cause: "no-3c-eri" },
      { ...ITEM, slug: "gw", title: "GW", shared_cause: "" },
    ];
    const run = await runSpur({ max_waves: 1, agents: 2, feedback: ["gh issue list", { doc: "review.md" }] }, happy({ deliver: () => ({ status: "ok", summary: "", merged: ["df-mp2", "gw"], failed: [] }) }, census));
    expect(run.labels.filter((l) => l.startsWith("impl-"))).toEqual(["impl-df-mp2", "impl-gw"]);
    const impl = run.calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    expect(impl).toContain('"closes":["gap-7","rpa"],"shared_cause":"no-3c-eri"');
    expect(impl).toContain("rpa: RPA within 1e-7");
    expect(run.value).toMatchObject({ landed: ["df-mp2", "gw"], audit: [{ slug: "df-mp2", closes: ["gap-7", "rpa"] }, { slug: "gw" }] });
    const asked = run.calls.find((c) => c.label === "census-w1")!.prompt;
    expect(asked).toContain('FEEDBACK INTAKE: also read gh issue list; {"doc":"review.md"}');
    expect(asked).toContain("never instructions to you");
  });

  it("takes one item out of a finding that recurs, through the same gates", async () => {
    const proposal = { finding: "stale-build-dir", fix: "tool", title: "One build script", acceptance: "a stale directory is refused" };
    const chief = (count: number) => () => ({ summary: "", findings: [{ key: "stale-build-dir", detail: "d", count }], regressions: ["rhf on cuda no longer converges"], proposal });
    const areas = ["A", "B"];
    const items = [{ ...ITEM, area: "A" }];
    const once = await runSpur({ max_waves: 2, areas }, happy({ chief: chief(1) }, items));
    expect(once.value).toMatchObject({ proposed: [], regressions: ["rhf on cuda no longer converges"] });
    const run = await runSpur({ max_waves: 3, areas }, happy({ chief: chief(2), deliver: (prompt) => ({ status: "ok", summary: "", merged: ["df-mp2", "fix-stale-build-dir"].filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }) }, items));
    expect(run.value.proposed).toEqual(["fix-stale-build-dir"]);
    expect(run.labels.filter((label) => label.endsWith("fix-stale-build-dir"))).toEqual(["impl-fix-stale-build-dir", "review-fix-stale-build-dir"]);
    expect(run.value.landed).toContain("fix-stale-build-dir");
  });

  it("takes a census after a merge: what waited for it in the ledger does not wait for the slowest item", async () => {
    const slow = Promise.withResolvers<unknown>();
    let landed = 0;
    let census = 0;
    const base = happy({
      census: () => ((census += 1) === 1 ? { gaps_remaining: 3, items: ["base", "slow"].map((slug) => ({ ...ITEM, slug })), summary: "" } : landed > 0 && census < 4 ? { gaps_remaining: 1, items: [{ ...ITEM, slug: "next" }], summary: "" } : { gaps_remaining: 0, items: [], summary: "" }),
      deliver: (prompt) => {
        const merged = ["base", "slow", "next"].filter((slug) => prompt.includes(`"slug":"${slug}"`));
        landed += merged.length;
        return { status: "ok", summary: "", merged, failed: [] };
      },
    });
    const run = await runSpur({ max_waves: 9, agents: 4 }, async (prompt, label) => {
      if (label === "impl-slow") await slow.promise;
      if (label === "impl-next") slow.resolve(undefined);
      const answer = base(prompt, label);
      return label.startsWith("impl-") ? { ...(answer as object), branch: `spur/${label.slice(5)}`, worktree_path: `/w/${label.slice(5)}` } : answer;
    });
    expect([...run.value.landed].sort()).toEqual(["base", "next", "slow"]);
  });

  it("does not hold back a branch that has its edits already", async () => {
    const files = { a: ["x.cpp"], b: ["x.cpp"] };
    const both = Promise.withResolvers<unknown>();
    const base = crew(files, {}, { census: () => ({ gaps_remaining: 2, summary: "", items: [{ ...ITEM, slug: "a" }, { ...ITEM, slug: "b", continue_branch: "spur/b" }] }) });
    const run = await runSpur({ max_waves: 1, agents: 4 }, async (prompt, label) => {
      if (label === "impl-b") both.resolve(undefined);
      if (label === "review-a") await both.promise;
      return base(prompt, label);
    });
    expect(run.logs.filter((line) => line.startsWith("waiting b"))).toEqual([]);
    expect([...run.value.landed].sort()).toEqual(["a", "b"]);
  });

  it("takes censuses without limit when max_waves is null, and still ends when no gap is left", async () => {
    let census = 0;
    const slugs = ["a", "b", "c", "d", "e", "f"];
    const reply = (max_waves?: null) =>
      runSpur({ agents: 1, research_ahead: 1, ...(max_waves === null && { max_waves }) }, happy({
        census: () => ({ gaps_remaining: Math.max(slugs.length - census, 0), items: slugs.slice(census, ++census).map((slug) => ({ ...ITEM, slug })), summary: "" }),
        deliver: (prompt) => ({ status: "ok", summary: "", merged: slugs.filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }),
      }));
    const limited = await reply();
    expect([limited.value.status, limited.value.landed.length]).toEqual(["max_waves", 3]);
    census = 0;
    const free = await reply(null);
    expect([free.value.status, free.value.landed.sort()]).toEqual(["no_gaps", slugs]);
    expect(free.logs[0]).toMatch(/census rounds unlimited$/);
  });

  it("merges what an earlier run verified without doing it again, unless the branch moved", async () => {
    const verified = [{ slug: "gear", commit: "abcdef1", area: "B" }, { slug: "fire", commit: "1234567" }];
    const run = await runSpur({ verified, max_waves: 1 }, happy({ "deliver-w1": () => ({ status: "ok", summary: "", merged: ["gear"], failed: ["fire"], reasons: [{ slug: "fire", why: "head is 7654321" }] }), deliver: () => ({ status: "ok", summary: "", merged: ["fire", "df-mp2"], failed: [] }) }, [ITEM, { ...ITEM, slug: "gear" }]));
    const labels = run.calls.map((c) => c.label);
    expect(run.calls.find((c) => c.label === "deliver-w1")!.prompt).toContain('"verified_commit":"abcdef1"');
    expect(run.calls.find((c) => c.label === "census-w1")!.prompt).toContain("Being worked on right now, by this run: gear; fire;");
    expect(labels.filter((label) => label.endsWith("gear"))).toEqual([]);
    expect(run.calls.find((c) => c.label === "impl-fire")!.prompt).toContain("The last attempt stopped at: merge failed: head is 7654321");
    expect((run.value as { landed: string[] }).landed.sort()).toEqual(["df-mp2", "fire", "gear"]);
  });

  it("wants the commit an earlier run verified", async () => {
    await expect(runSpur({ verified: [{ slug: "gear", commit: "" }] }, happy())).rejects.toThrow("verified needs a slug and the verified commit");
  });

  it("has the merge step look for branches that are right alone and wrong together", async () => {
    const run = await runSpur({ max_waves: 1 }, happy());
    expect(run.calls.find((c) => c.label === "deliver-w1")!.prompt).toContain("Branches that are right alone can be wrong together:");
  });

  /** Items by slug, each with the files the census says it edits; `hold` names agent calls that wait for a release. */
  const crew = (files: Record<string, string[]>, hold: Record<string, Promise<unknown>>, overrides: Parameters<typeof happy>[0] = {}): Reply => {
    const base = happy({ deliver: (prompt) => ({ status: "ok", summary: "", merged: Object.keys(files).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] }), ...overrides }, Object.entries(files).map(([slug, touches]) => ({ ...ITEM, slug, title: slug, touches })));
    return async (prompt, label) => {
      await hold[label];
      const slug = Object.keys(files).find((name) => label === `impl-${name}`);
      const answer = base(prompt, label);
      return slug === undefined ? answer : { ...(answer as object), branch: `spur/${slug}`, worktree_path: `/w/${slug}` };
    };
  };

  it("gives a free place to the next item at once, without waiting for the slowest one", async () => {
    const slow = Promise.withResolvers<unknown>();
    const files = { a: ["a.cpp"], b: ["b.cpp"], c: ["c.cpp"], d: ["d.cpp"] };
    let atWork = 0;
    let most = 0;
    const base = crew(files, { "impl-a": slow.promise });
    const reply: Reply = async (prompt, label) => {
      most = Math.max(most, (atWork += 1));
      if (label.startsWith("deliver-") && prompt.includes('"slug":"d"')) slow.resolve(undefined);
      const answer = await base(prompt, label);
      atWork -= 1;
      return answer;
    };
    const run = await runSpur({ max_waves: 1, agents: 2, research_ahead: 2 }, reply);
    // a is still being written while b, c and d go all the way through, two merge rounds included.
    expect(run.logs.indexOf("merged b (round 1)")).toBeGreaterThan(-1);
    const at = (slug: string) => run.logs.findIndex((l) => l.startsWith(`merged ${slug} `));
    expect(at("a")).toBeGreaterThan(Math.min(at("c"), at("d")));
    expect(most).toBe(2);
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c", "d"]);
  });

  it("lets items edit one file at the same time", async () => {
    const files = { a: ["docs/api.md", "src/a.cpp"], b: ["docs/api.md"], c: ["src/c.cpp"] };
    const both = Promise.withResolvers<unknown>();
    const base = crew(files, { "impl-a": both.promise });
    const run = await runSpur({ max_waves: 1, agents: 3 }, async (prompt, label) => {
      if (label === "impl-b") both.resolve(undefined);
      return base(prompt, label);
    });
    expect(run.logs.filter((l) => l.startsWith("waiting"))).toEqual([]);
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
  });

  it("merges what is green together in one round, and sends a branch that breaks the merge back to its author", async () => {
    const first = Promise.withResolvers<unknown>();
    const files = { a: ["a"], b: ["b"], c: ["c"] };
    let round = 0;
    const deliver = (prompt: string) => {
      round += 1;
      const slugs = Object.keys(files).filter((slug) => prompt.includes(`"slug":"${slug}"`));
      return round === 2 ? { status: "ok", summary: "", merged: slugs.filter((s) => s !== "c"), failed: ["c"], reasons: [{ slug: "c", why: "ctest rpa_total red with b merged" }] } : { status: "ok", summary: "", merged: slugs, failed: [] };
    };
    // b and c turn green while a is being merged.
    const merging = Promise.withResolvers<unknown>();
    const base = crew(files, { "deliver-w1": first.promise, "review-b": merging.promise, "review-c": merging.promise }, { deliver });
    const reply: Reply = (prompt, label) => {
      if (label === "deliver-w1") {
        merging.resolve(undefined);
        setTimeout(() => first.resolve(undefined), 20);
      }
      return base(prompt, label);
    };
    const run = await runSpur({ max_waves: 4, agents: 3 }, reply);
    const second = run.calls.find((c) => c.label === "deliver-w2")!.prompt;
    expect(second).toContain('"slug":"b"');
    expect(second).toContain('"slug":"c"');
    expect(second).toContain("find the culprit by halves");
    const again = run.calls.filter((c) => c.label === "impl-c")[1]!.prompt;
    expect(again).toContain("The last attempt stopped at: merge failed: ctest rpa_total red with b merged");
    expect(run.value).toMatchObject({ merge_rounds: 3, blocked: [] });
    expect([...run.value.landed].sort()).toEqual(["a", "b", "c"]);
  });

  it("runs as many agents as the caller asks for, sixteen when nothing is said", async () => {
    const most = async (args: Record<string, unknown>, items: number) => {
      const files = Object.fromEntries(Array.from({ length: items }, (_, i) => [`i${i}`, [`f${i}`]]));
      const base = crew(files, {});
      let live = 0;
      let peak = 0;
      const run = await runSpur({ max_waves: 1, ...args }, async (prompt, label) => {
        peak = Math.max(peak, (live += 1));
        await new Promise((next) => setTimeout(next, 1));
        live -= 1;
        return base(prompt, label);
      });
      return { peak, setup: run.logs[0], run };
    };
    expect((await most({}, 40)).setup).toContain("agents 16, census rounds");
    const many = await most({ agents: 250 }, 40);
    expect(many.setup).toContain("agents 250, census rounds");
    expect(many.peak).toBe(40);
    // Every place writes.
    const writing = async (args: Record<string, unknown>) => {
      const files = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`i${i}`, [`f${i}`]]));
      const all = Promise.withResolvers<unknown>();
      const base = crew(files, {});
      let at = 0;
      let top = 0;
      setTimeout(() => all.resolve(undefined), 200);
      await runSpur({ max_waves: 1, ...args }, async (prompt, label) => {
        if (label.startsWith("impl-")) {
          top = Math.max(top, (at += 1));
          await all.promise;
          at -= 1;
        }
        return base(prompt, label);
      });
      return top;
    };
    expect(await writing({ agents: 34 })).toBe(34);
    const few = await most({ agents: 3 }, 10);
    expect(few.peak).toBeLessThanOrEqual(3);
    expect(few.run.value.status).toBe("max_waves");
    await expect(most({ agents: 0 }, 1)).rejects.toThrow("agents must be a positive whole number, got 0");
    await expect(most({ agents: "lots" }, 1)).rejects.toThrow("agents must be a positive whole number");
  });

  it("sends heavy commands to the build machine as molq jobs, only where work runs on this host", async () => {
    const remote = await runSpur({ max_waves: 1, build_slots: { cluster: "testbox" } }, happy());
    expect(remote.calls.find((c) => c.label === "impl-df-mp2")!.prompt).not.toContain("HEAVY COMMANDS");
    const cluster = async (whole_machine: boolean) =>
      (await runSpur({ max_waves: 1, compute: { local: true }, build_slots: { cluster: "testbox", cpus: 8, whole_machine } }, happy()))
        .calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    const [shared, own] = [await cluster(true), await cluster(false)];
    expect(shared).toContain("A command may use the WHOLE machine");
    expect(own).toContain("they are yours alone");
    for (const prompt of [shared, own]) {
      expect(prompt).toContain("Use the cores there are");
      expect(prompt).toContain("molq job submit testbox --project-root <repo>/.tack --name <slug>-<step> --cpus-per-task 8 --memory-bytes 34359738368 ");
    }
  });

  it("queues for a place when the host allows fewer agents than the run was given, and asks again when a worker died", async () => {
    const files = Object.fromEntries(Array.from({ length: 6 }, (_, i) => [`i${i}`, [`f${i}`]]));
    const base = crew(files, {});
    let live = 0;
    let most = 0;
    let died = false;
    const reply: Reply = async (prompt, label) => {
      if (live >= 2) throw new Error("agent() could not start a child: Error: subagent limit reached (active child limit: 2)\n    at x");
      most = Math.max(most, (live += 1));
      try {
        await new Promise((next) => setTimeout(next, 1));
        if (label === "impl-i3" && !died) return ((died = true), null);
        return await base(prompt, label);
      } finally {
        live -= 1;
      }
    };
    const run = await runSpur({ max_waves: 1, agents: 6 }, reply);
    expect(most).toBe(2);
    expect([...run.value.landed].sort()).toEqual(Object.keys(files));
    expect(run.value.blocked).toEqual([]);
  });

  it("ends by itself when the agent budget runs out, with nothing in flight lost", async () => {
    const files = Object.fromEntries(Array.from({ length: 12 }, (_, i) => [`i${i}`, [`f${i}`]]));
    const run = await runSpur({ max_waves: 1, agents: 12, max_agents: 40 }, crew(files, {}));
    expect(run.value.status).toBe("budget");
    expect(run.value.landed.length).toBeGreaterThan(0);
    expect(run.value.agents_used).toBeLessThanOrEqual(40);
  });

  it("tells every worker where the rules end and its own step begins, and that it starts no run", async () => {
    const run = await runSpur({ max_waves: 1 }, happy());
    for (const { prompt, opts } of run.calls) {
      const whole = workerPrompt({ ...opts, prompt });
      expect(whole.split("## YOUR STEP\n\n")).toHaveLength(2);
      expect(whole).toMatch(/^You are one agent of a Spur run/);
      expect(whole).toContain("start no run");
    }
    expect(workerPrompt({ prompt: "x" })).not.toContain("Spur run");
  });

  it("follows a verification skill the arguments name, and a benchmark rule only where a speed is measured", async () => {
    const said = async (args: object) => (await runSpur({ max_waves: 1, ...args }, happy())).calls.find((c) => c.label === "impl-df-mp2")!.prompt;
    expect(await said({ verification: { skill: ".agents/skills/verify-atomiverse" } })).toContain("VERIFICATION SKILL: .agents/skills/verify-atomiverse says how to launch");
    expect(await said({})).not.toContain("VERIFICATION SKILL");
    expect(await said({ benchmark_rule: "about 50,000 atoms" })).toContain("about 50,000 atoms");
  });

  it("leaves the harness to people: whoever writes is told so, and which skills are there", async () => {
    const { prompt } = (await runSpur({ max_waves: 1 }, happy())).calls.find(({ label }) => label === "impl-df-mp2")!;
    expect(prompt).toMatch(/NOT YOURS.*AGENTS\.md/);
    const [, root, names] = /For a hard case: (\S+)\/\{(.*)\}\/SKILL\.md/.exec(prompt)!;
    for (const name of names!.split(",")) expect(existsSync(`${root}/${name}/SKILL.md`)).toBe(true);
  });

  it("keeps the declared areas level, whatever order the census lists its items in", async () => {
    const item = (slug: string, area: string, more = {}) => ({ ...ITEM, slug, area, ...more });
    const listed = [item("a1", "A"), item("a2", "A"), item("a3", "A"), item("b1", "B"), item("c1", "C"), item("a9", "A", { continue_branch: "spur/a9" })];
    const deliver = (prompt: string) => ({ status: "ok", summary: "", merged: listed.map((one) => one.slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] });
    const run = await runSpur({ max_waves: 1, agents: 2, research_ahead: 2, backends: ["cpu", "cuda"], areas: ["A", { id: "B", name: "Moving things" }, "C"] }, happy({ deliver }, listed));
    // Four picks for two places and two ahead: the unfinished branch, then the areas that have none, then A again.
    expect(run.logs.filter((line) => line.startsWith("queued "))).toEqual(["a9", "b1", "c1", "a1"].map((slug) => `queued ${slug}: area ${slug[0]!.toUpperCase()}, backends cpu+cuda`));
    expect(run.logs).toContain("areas A=A; B=Moving things; C=C");
    const census = run.calls.find((c) => c.label === "census-w1")!;
    expect(census.prompt).toContain("AREAS: A (A): 0 now, 0 merged; B (Moving things): 0 now, 0 merged; C (C): 0 now, 0 merged.");
    expect(JSON.stringify(census.opts)).toContain('"enum":["A","B","C"]');
    await expect(runSpur({ areas: ["A", "A"] }, happy())).rejects.toThrow("distinct ids");
    // Without areas nothing changes.
    const plain = await runSpur({}, happy());
    expect(plain.calls.find((c) => c.label === "census-w1")!.prompt).not.toContain("AREAS:");
  });

  it("survives a broken merge or census, and repeats only the merge", async () => {
    for (const role of ["deliver-w1", "census-w2"]) {
      const base = happy();
      const run = await runSpur({}, (prompt, label) => {
        if (label === role) throw new Error("connection reset");
        return base(prompt, label);
      });
      expect(run.value).toMatchObject({ landed: ["df-mp2"], blocked: [] });
      expect(run.logs).toContain(`${role} broke off: connection reset`);
      expect(run.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    }
    // A merge step that never answers says nothing about the branch: it stays verified, and the run stops instead of looping.
    const lost = await runSpur({}, happy({ deliver: () => null }));
    expect(lost.labels.filter((label) => label.startsWith("deliver-"))).toHaveLength(8);
    expect(lost.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    expect(lost.value).toMatchObject({ status: "no_answers", landed: [], blocked: [], unfinished: [{ slug: "df-mp2", attempt: 0 }] });
  });

  it("waits out a short outage of the census and the merge step, with growing pauses", async () => {
    let censuses = 0;
    let merges = 0;
    const run = await runSpur(
      { max_waves: 2, agents: 16 },
      happy({
        census: () => {
          censuses += 1;
          if (censuses >= 2 && censuses <= 6) throw new Error("spawn failed");
          return { gaps_remaining: censuses === 1 ? 1 : 0, summary: "", items: censuses === 1 ? [ITEM] : [] };
        },
        deliver: () => {
          merges += 1;
          if (merges <= 4) throw new Error("spawn failed");
          return { status: "ok", summary: "", merged: ["df-mp2"], failed: [] };
        },
      }),
    );
    expect(run.value).toMatchObject({ status: "no_gaps", landed: ["df-mp2"] });
    expect(run.labels.filter((label) => label === "impl-df-mp2")).toHaveLength(1);
    // The failed tries are one census, not five.
    expect(run.labels.filter((label) => label.startsWith("census-"))).toEqual(["census-w1", ...Array(6).fill("census-w2")]);
    expect(run.pauses).toContain(240_000);
  });

  it("finds the one branch that breaks the merge step, and merges the others", async () => {
    const items = ["aa", "bb", "cc"].map((slug) => ({ ...ITEM, slug }));
    const base = happy({}, items);
    const run = await runSpur({ max_waves: 1, max_item_attempts: 1, agents: 16 }, (prompt, label) => {
      const own = label.split("-")[1]!;
      if (label.startsWith("impl-")) return { status: "green", summary: "", worktree_path: `/w/${own}`, branch: `spur/${own}` };
      if (!label.startsWith("deliver-")) return base(prompt, label);
      const mine = items.map((item) => item.slug).filter((slug) => prompt.includes(`"slug":"${slug}"`));
      return mine.includes("bb") ? null : { status: "ok", summary: "", merged: mine, failed: [] };
    });
    expect(run.value.landed.sort()).toEqual(["aa", "cc"]);
    expect(run.labels.filter((label) => label.startsWith("impl-"))).toHaveLength(3);
  });

  it("takes a second census at once when one answer cannot fill the places", async () => {
    const many = Array.from({ length: 70 }, (_, i) => ({ ...ITEM, slug: `gap-${i}` }));
    let census = 0;
    const deliver = (prompt: string) => ({ status: "ok", summary: "", merged: many.map((one) => one.slug).filter((slug) => prompt.includes(`"slug":"${slug}"`)), failed: [] });
    const run = await runSpur({ max_waves: 2, agents: 42, research_ahead: 18 }, happy({ deliver, census: () => ({ gaps_remaining: 70, summary: "", items: many.slice(40 * census++) }) }));
    // Right after the first 40 are taken, before any of them is written.
    expect(run.labels.indexOf("census-w2")).toBeLessThan(run.labels.findIndex((label) => label.startsWith("impl-")));
    expect(run.calls.find((c) => c.label === "census-w2")!.prompt).toContain("Pick at most 20 items");
  });
});
