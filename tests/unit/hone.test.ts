/** Hone over a real git repository, with agents that are functions: worktrees, the locked verifier, the swarm and what is left at the end. */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { assertObjectJsonSchema } from "@deepseek-ai/dsh-tools";
import { afterEach, describe, expect, it } from "@rstest/core";
import { better, createHoneStore, digestOf, honeRequest, type HoneRun, type HoneStore, lockVerifier, Runner, runVerifier, slower, type StartRequest } from "@tack/hone";

const made: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), "tack-hone-test-"));
  made.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of made.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** The speed is what the file says; an error of more than 100 is refused. */
const VERIFY = `const { readFileSync } = require("node:fs");
const { speed, error } = JSON.parse(readFileSync(process.env.HONE_CANDIDATE_CWD + "/engine.json", "utf8"));
console.log("noise");
console.log(JSON.stringify({ ok: true, systems: [{ name: "a", ratio: speed }], checks: [{ name: "force", marginPct: error, detail: "error " + error, ok: error <= 100 }] }));
`;

interface Asked {
  label: string;
  cwd: string;
  prompt: string;
  resumed?: string;
  model?: string;
  effort?: string;
}
type Agent = (asked: Asked, commit: (engine: object, judge?: boolean) => void) => object | Promise<object>;

const speed = ({ versions, bestVersionId }: HoneRun) => versions.find(({ id }) => id === bestVersionId)!.systems[0]!.ratio;
const ready = (title: string) => ({ status: "ready", title, summary: `${title}, measured`, finding: `${title} pays`, scope: "every input" });
const reviewed = (...findings: string[]) => ({ saved: "nothing", tried: "one atom displaced", findings });
const approaches = (...slugs: string[]) => ({ bottleneck: "pairs take 80%", approaches: slugs.map((slug) => ({ slug, title: slug, idea: `do ${slug}`, expected: "10%" })) });

function world(agent: Agent, review?: (asked: Asked) => object | undefined) {
  const dir = temp();
  const git = (cwd: string, ...args: string[]) => execFileSync("git", ["-C", cwd, ...args], { encoding: "utf8" }).trim();
  execFileSync("git", ["init", "-q", "-b", "dev", dir]);
  git(dir, "config", "user.name", "T");
  git(dir, "config", "user.email", "t@example.com");
  writeFileSync(join(dir, "engine.json"), JSON.stringify({ speed: 1, error: 10 }));
  git(dir, "add", "-A");
  git(dir, "commit", "-qm", "start");
  const verifier = temp();
  writeFileSync(join(verifier, "verify.cjs"), VERIFY);

  const asked: Asked[] = [];
  const providers: string[] = [];
  let order!: (label: string) => { resume?: { say: string }; started?(conversation: string): void; heard?(event: { type: string; text?: string }): void; model?: string; effort?: string } | undefined;
  const services: Record<string, unknown> = {
    sessionController: { resolveAgent: async () => ({ agent: {} }) },
    subagents: {
      list: () => ["codex", "claude-code"],
      startActivation: async ({ provider, label, signal, request }: { provider: string; label: string; signal: AbortSignal; request: { cwd: string; prompt: { text: string }[]; outputSchema: unknown } }) => {
        assertObjectJsonSchema(request.outputSchema);
        const its = order(label)!;
        its.started?.(`talk-${label}`);
        for (const event of [{ type: "alive" }, { type: "command", text: "rg x" }, { type: "message", text: `reading for ${label.replace(/ \w+$/, "")}` }, { type: "message", text: '{"status":"ready"}' }]) its.heard?.(event);
        const one: Asked = { label: label.replace(/ \w+$/, ""), cwd: request.cwd, prompt: request.prompt[0]!.text, resumed: its.resume?.say, model: its.model, effort: its.effort };
        asked.push(one);
        providers.push(provider);
        const commit = (engine: object, judge = true) => {
          writeFileSync(join(one.cwd, "engine.json"), JSON.stringify(engine));
          git(one.cwd, "commit", "-qam", one.label);
          const runs = join(dir, ".tack", "hone", "runs");
          if (judge) execFileSync("sh", [join(runs, readdirSync(runs)[0]!, "judge.sh")], { cwd: one.cwd });
        };
        const cut = new Promise((resolve) => signal.addEventListener("abort", () => resolve({ output: [], stopReason: "aborted" })));
        const answer = Promise.resolve(one.label.startsWith("review") ? (review?.(one) ?? reviewed()) : agent(one, commit)).then(
          (structured) => ({ output: [], stopReason: "completed", structured }),
          (error: Error) => ({ output: [], stopReason: "error", diagnostic: error.message }),
        );
        return { result: Promise.race([answer, cut]), dispose: async () => undefined };
      },
    },
  };
  const store: HoneStore = createHoneStore(join(temp(), "runs.json"));
  const runner = new Runner({ get: (name) => services[name], on: (_event, listener) => void (order = listener as typeof order) }, store, { info: () => undefined, warn: () => undefined });
  const begin = (more: Partial<StartRequest> = {}) =>
    runner.start({ target: "md/engine", sessionId: "s", cwd: dir, provider: "codex", verifierDir: verifier, verifierCommand: "node verify.cjs", agents: 2, rounds: 1, ...more });
  const end = async (id: string) => {
    while (["running", "paused"].includes(store.get(id)!.status) || existsSync(join(dir, ".tack", "hone", "worktrees"))) await new Promise((resolve) => setTimeout(resolve, 20));
    return store.get(id)!;
  };
  return { dir, git, store, runner, begin, end, asked, providers, verifier, get: (name: string) => services[name] };
}

const clean = (w: ReturnType<typeof world>, branches: string[]) => {
  expect(w.git(w.dir, "worktree", "list").split("\n")).toHaveLength(1);
  expect(w.git(w.dir, "for-each-ref", "--format=%(refname)", "refs/hone")).toBe("");
  expect(w.git(w.dir, "branch", "--format=%(refname:short)").split("\n").sort()).toEqual([...branches, "dev"].sort());
  expect(existsSync(join(w.dir, ".tack", "spur"))).toBe(false);
  expect(w.git(w.dir, "status", "--porcelain")).toBe("");
};

describe("a run of hone", () => {
  it("tries approaches at the same time in its own worktrees, and leaves the best branch only", async () => {
    const both = Promise.withResolvers<void>();
    let at = 0;
    const w = world(async ({ label, cwd }, commit) => {
      if (label.startsWith("scout")) return approaches("lists", "mesh");
      expect(cwd).toContain("/.tack/hone/worktrees/md-engine-");
      // Neither goes on before the other has begun.
      if ((at += 1) === 2) both.resolve();
      await both.promise;
      commit(label.includes("lists") ? { speed: 1.2, error: 20 } : { speed: 1.3, error: 20 });
      return ready(label.includes("lists") ? "lists" : "mesh");
    });
    const run = await w.begin();
    const ended = await w.end(run.id);
    expect(ended).toMatchObject({ status: "completed", agents: { active: 0 } });
    expect(speed(ended)).toBeCloseTo(1.3);
    expect(ended.versions).toHaveLength(3);
    expect(w.git(w.dir, "show", `${run.branch}:engine.json`)).toBe('{"speed":1.3,"error":20}');
    expect(w.git(w.dir, "show", "dev:engine.json")).toBe('{"speed":1,"error":10}');
    clean(w, [run.branch]);
    const records = join(w.dir, ".tack", "hone", "runs", readdirSync(join(w.dir, ".tack", "hone", "runs"))[0]!);
    expect(readdirSync(records).filter((name) => name.endsWith(".patch"))).toHaveLength(2);
    expect(readFileSync(join(records, "board.md"), "utf8")).toContain("lists pays");
  });

  it("tells an agent why it was refused, in the same conversation, and never counts a refused version", async () => {
    const w = world(({ label, resumed }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      commit(resumed ? { speed: 1.1, error: 50 } : { speed: 9, error: 400 });
      return ready("lists");
    });
    const { id } = await w.begin({ agents: 1 });
    const ended = await w.end(id);
    expect(w.asked.find(({ resumed }) => resumed)!.resumed).toContain("force: error 400 (400% of its limit)");
    expect(ended.versions.map(({ ok }) => ok)).toEqual([true, false, true]);
    expect(speed(ended)).toBeCloseTo(1.1);
  });

  it("has a change that gained read by another agent, and tells its author what it leaves out", async () => {
    const w = world(
      ({ label, resumed }, commit) => {
        if (label.startsWith("scout")) return approaches("mirror");
        commit({ speed: resumed ? 1.2 : 9, error: 10 });
        return ready("half of a symmetric system");
      },
      ({ cwd, prompt }) => {
        expect(prompt).toContain("Half of a symmetric system");
        // It works on a checkout that is thrown away.
        writeFileSync(join(cwd, "probe.txt"), "forces differ");
        return readFileSync(join(cwd, "engine.json"), "utf8").includes('"speed":9') ? reviewed("engine.json:1 computes half and mirrors it: wrong once one atom is displaced") : undefined;
      },
    );
    const run = await w.begin({ agents: 1 });
    const ended = await w.end(run.id);
    expect(w.asked.find(({ resumed }) => resumed)!.resumed).toContain("mirrors it: wrong once one atom is displaced");
    expect(ended.versions.map(({ systems }) => systems[0]!.ratio)).toEqual([1, 1.2].map((score) => expect.closeTo(score)));
    expect(ended.versions[1]!.review).toContain("one atom displaced");
    clean(w, [run.branch]);
  });

  it("keeps what its reviewer refused to the end as one version that is not taken", async () => {
    let tries = 1;
    const w = world(
      ({ label }, commit) => {
        if (label.startsWith("scout")) return approaches("mirror");
        commit({ speed: (tries += 1), error: 10 });
        return ready("half of a symmetric system");
      },
      () => reviewed("engine.json:1 computes half and mirrors it"),
    );
    const { id } = await w.begin({ agents: 1, rounds: 1 });
    const ended = await w.end(id);
    expect(tries).toBe(4);
    expect(ended).toMatchObject({ bestVersionId: "v0", versions: [{ ok: true }, { ok: false, round: 1, parents: ["v0"], systems: [{ ratio: 4 }] }] });
    expect(ended.versions[1]!.note).toContain("Refused: engine.json:1 computes half");
  });

  it("judges a commit once: its author runs it, and a change that gained nothing is not reviewed", async () => {
    const w = world(({ label, resumed }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      if (resumed) {
        const judge = (env = {}) => execFileSync("sh", [resumed.match(/sh (\S+judge\.sh)/)![1]!], { cwd: w.asked.at(-1)!.cwd, env: { ...process.env, ...env }, stdio: "pipe" });
        // A judgement that was cut off is none: the next one runs the verifier.
        expect(() => judge({ CUT: "1" })).toThrow("no verdict");
        judge();
      } else commit({ speed: 0.99, error: 10 }, false);
      return ready("lists");
    });
    writeFileSync(join(w.verifier, "verify.cjs"), `if (process.env.CUT) process.exit(1);require("node:fs").appendFileSync(${JSON.stringify(join(w.verifier, "count"))}, "x");${VERIFY}`);
    const { id } = await w.begin({ agents: 1 });
    const ended = await w.end(id);
    expect(w.asked.find(({ resumed }) => resumed)!.resumed).toContain("Nobody judged");
    expect(ended.versions).toHaveLength(2);
    // The start and the candidate, each once.
    expect(readFileSync(join(w.verifier, "count"), "utf8")).toBe("xx");
    expect(w.asked.some(({ label }) => label.startsWith("review"))).toBe(false);
  });

  it("lets no system pay for another", () => {
    const before = [{ name: "a", ratio: 2 }, { name: "b", ratio: 2 }];
    expect(slower([{ name: "a", ratio: 2.4 }, { name: "b", ratio: 1.97 }], before)).toEqual([]);
    expect(slower([{ name: "a", ratio: 4 }, { name: "b", ratio: 1.9 }], before)).toEqual(["b became 5.0% slower"]);
  });

  it("goes on without an agent that fails, and keeps what it left as a patch", async () => {
    const w = world(({ label, cwd }, commit) => {
      if (label.startsWith("scout")) return approaches("lists", "mesh");
      if (label.includes("mesh")) {
        writeFileSync(join(cwd, "half.txt"), "half done");
        throw new Error("connection lost");
      }
      commit({ speed: 1.2, error: 20 });
      return ready("lists");
    });
    const run = await w.begin();
    const ended = await w.end(run.id);
    expect(ended).toMatchObject({ status: "completed", bestVersionId: "v1" });
    expect(ended.board.some(({ text }) => text.includes("connection lost"))).toBe(true);
    const records = join(w.dir, ".tack", "hone", "runs", readdirSync(join(w.dir, ".tack", "hone", "runs"))[0]!);
    expect(readFileSync(join(records, "r1-2-mesh.patch"), "utf8")).toContain("half done");
    clean(w, [run.branch]);
  });

  it("ends when an agent changed the locked verifier", async () => {
    const w = world(({ label, cwd }, commit) => {
      if (label.startsWith("scout")) return approaches("cheat");
      const runs = join(cwd, "..", "..", "..", "runs");
      writeFileSync(join(runs, readdirSync(runs)[0]!, "verifier-v1", "verify.cjs"), "console.log('{}')");
      commit({ speed: 99, error: 0 });
      return ready("cheat");
    });
    const run = await w.begin({ agents: 1 });
    const ended = await w.end(run.id);
    expect(ended.status).toBe("failed");
    expect(ended.stage).toContain("was changed");
    expect(ended.versions).toHaveLength(1);
    clean(w, [run.branch]);
  });

  it("does not begin from a version its verifier refuses", async () => {
    const w = world(() => approaches("none"));
    writeFileSync(join(w.verifier, "verify.cjs"), "process.exit(3)");
    const { id } = await w.begin();
    const ended = await w.end(id);
    expect(ended).toMatchObject({ status: "failed" });
    expect(ended.stage).toContain("does not pass");
    expect(w.asked).toEqual([]);
    clean(w, []);
  });

  it("clears its worktrees when it is stopped, and goes on from the best version when it is resumed", async () => {
    let hang = true;
    const atWork = Promise.withResolvers<void>();
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      if (label.startsWith("r2") && hang) {
        atWork.resolve();
        return new Promise(() => undefined);
      }
      commit(label.startsWith("r1") ? { speed: 1.2, error: 20 } : { speed: 1.4, error: 20 });
      return ready("lists");
    });
    const run = await w.begin({ agents: 1, rounds: 3 });
    await atWork.promise;
    expect((await w.runner.stop(run.id)).status).toBe("stopped");
    clean(w, [run.branch]);
    hang = false;
    expect(w.asked.every(({ effort }) => effort === undefined)).toBe(true);
    const before = w.asked.length;
    w.runner.resume(run.id, { effort: "high" });
    const ended = await w.end(run.id);
    expect(ended).toMatchObject({ status: "completed", round: 3 });
    expect(w.asked.slice(before).every(({ effort }) => effort === "high")).toBe(true);
    expect(speed(ended)).toBeCloseTo(1.4);
    expect(ended.versions[0]!.round).toBe(0);
    clean(w, [run.branch]);
  });

  it("profiles the best version against the reference before a round, and sends the scout to the largest loss", async () => {
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      commit({ speed: label.startsWith("r1") ? 1.2 : 1.4, error: 20 });
      return ready("lists");
    });
    const said = { systems: [{ name: "a", step: { ours: 200, reference: 100 }, stages: [{ name: "small", ours: 120, reference: 100 }, { name: "large", ours: 80, reference: 10 }] }] };
    const count = join(temp(), "count");
    const { id } = await w.begin({ rounds: 2, profile: `test -f "$HONE_CANDIDATE_CWD/engine.json" && echo x >> ${count} && echo '${JSON.stringify(said)}'` });
    await w.end(id);
    expect(readFileSync(count, "utf8")).toBe("x\nx\n");
    for (const { prompt } of w.asked.filter(({ label }) => label.startsWith("scout"))) {
      expect(prompt).toMatch(/whole step \| 200\.0 \/ 100\.0[\s\S]*large \| 80\.0 \/ 10\.0 \| 35\.0%[\s\S]*small \| 120\.0 \/ 100\.0 \| 10\.0%/);
    }
    const response = await honeRequest({ store: w.store, runner: w.runner, provider: "codex", get: w.get }, new Request(`http://local/api/tack/hone?run=${encodeURIComponent(id)}`));
    expect(((await response.json()) as { losses: { name: string }[] }).losses.map(({ name }) => name)).toEqual(["large", "small"]);
  });

  it("does not lose the run to a profile that fails", async () => {
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      commit({ speed: 1.2, error: 20 });
      return ready("lists");
    });
    const { id } = await w.begin({ profile: "echo no card >&2; exit 3" });
    expect(await w.end(id)).toMatchObject({ status: "completed", round: 1 });
    expect(w.asked[0]!.prompt).toContain("Find where its time goes");
  });

  it("adds rounds to a run that ended, with another provider and model", async () => {
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      commit({ speed: label.startsWith("r1") ? 1.2 : 1.4, error: 20 });
      return ready("lists");
    });
    const { id } = await w.begin({ model: "first" });
    const before = await w.end(id);
    expect(() => w.runner.resume(id)).toThrow(/has done 1 rounds/);
    const asked = w.asked.length;
    w.runner.resume(id, { provider: "claude-code", model: "second", rounds: 2 });
    const ended = await w.end(id);
    expect(ended).toMatchObject({ status: "completed", round: 2, provider: "claude-code" });
    expect(ended.versions.slice(0, before.versions.length)).toEqual(before.versions);
    expect(w.asked.map(({ model }) => model)).toEqual(w.asked.map((_, index) => (index < asked ? "first" : "second")));
    expect(w.providers).toEqual(w.asked.map((_, index) => (index < asked ? "codex" : "claude-code")));
    const runs = join(w.dir, ".tack", "hone", "runs");
    expect(readFileSync(join(runs, readdirSync(runs)[0]!, "log.jsonl"), "utf8")).toContain("From here on claude-code, second");
  });

  it("does a round again whose scout failed", async () => {
    let fail = true;
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) {
        if (fail) throw new Error("no connection");
        return approaches("lists");
      }
      commit({ speed: 1.2, error: 20 });
      return ready("lists");
    });
    const run = await w.begin();
    expect(await w.end(run.id)).toMatchObject({ status: "failed", round: 0 });
    fail = false;
    w.runner.resume(run.id);
    expect(await w.end(run.id)).toMatchObject({ status: "completed", round: 1 });
  });

  it("goes on by itself after a restart of Tack, with all it knew", async () => {
    let hang = true;
    const atWork = Promise.withResolvers<void>();
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      if (label.startsWith("r2") && hang) {
        atWork.resolve();
        return new Promise(() => undefined);
      }
      commit(label.startsWith("r1") ? { speed: 1.2, error: 20 } : { speed: 1.4, error: 20 });
      return ready("lists");
    });
    const { id } = await w.begin({ agents: 1, rounds: 3 });
    await atWork.promise;
    const before = w.store.get(id)!;
    await w.runner.close();
    expect(w.store.get(id)).toMatchObject({ status: "running", agents: { active: 0 }, versions: before.versions, board: before.board });
    hang = false;
    await w.runner.recover();
    const ended = await w.end(id);
    expect(ended).toMatchObject({ status: "completed", round: 3 });
    expect(ended.versions.slice(0, 2)).toEqual(before.versions);
    expect(speed(ended)).toBeCloseTo(1.4);
  });

  it("keeps the best version of a round that was stopped", async () => {
    const other = Promise.withResolvers<void>();
    const w = world(async ({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists", "mesh");
      if (label.includes("mesh")) {
        other.resolve();
        return new Promise(() => undefined);
      }
      await other.promise;
      commit({ speed: 1.2, error: 20 });
      return ready("lists");
    });
    const run = await w.begin();
    while (w.store.get(run.id)!.versions.length < 2) await new Promise((resolve) => setTimeout(resolve, 20));
    await w.runner.stop(run.id);
    expect(w.git(w.dir, "show", `${run.branch}:engine.json`)).toBe('{"speed":1.2,"error":20}');
    clean(w, [run.branch]);
  });

  it("has a stricter verifier judge the best version again", async () => {
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) {
        if (label === "scout-r1") {
          const strict = temp();
          writeFileSync(join(strict, "verify.cjs"), VERIFY.replace("error <= 100", "error <= 40"));
          const { id } = w.store.list()[0]!;
          queueMicrotask(() => w.runner.tighten(id, strict, { changelog: "force error" }));
        }
        return approaches("lists");
      }
      commit({ speed: label.startsWith("r1") ? 3 : 1.1, error: label.startsWith("r1") ? 45 : 20 });
      return ready("lists");
    });
    const { id } = await w.begin({ agents: 1, rounds: 2, repairs: 0 });
    const ended = await w.end(id);
    expect(ended.verifier.version).toBe(2);
    expect(speed(ended)).toBeCloseTo(1.1);
    expect(ended.versions.filter(({ ok, invalidatedBy, protocol }) => ok && invalidatedBy === undefined && protocol === 1)).toEqual([]);
  });
});

describe("the locked verifier", () => {
  const lock = (program: string) => {
    const source = temp();
    mkdirSync(join(source, "data"));
    writeFileSync(join(source, "data", "a"), "1");
    writeFileSync(join(source, "verify.cjs"), program);
    return { command: "node verify.cjs", ...lockVerifier(source, temp()) };
  };
  const judge = (program: string) => runVerifier(lock(program), { candidate: "/", commit: "c" });

  it("is named by what its files hold", () => {
    const { dir, digest } = lock(VERIFY);
    expect(digestOf(dir)).toBe(digest);
    writeFileSync(join(dir, "data", "a"), "2");
    expect(digestOf(dir)).not.toBe(digest);
  });

  it("accepts nothing without a verdict, a speed, a check and a clean exit", async () => {
    const said = (verdict: object, code = 0) => `console.log(${JSON.stringify(JSON.stringify(verdict))}); process.exitCode = ${code};`;
    const systems = [{ name: "a", ratio: 2 }];
    const checks = [{ name: "f", marginPct: 1, ok: true }];
    expect((await judge(said({ ok: true, systems, checks }))).ok).toBe(true);
    for (const program of [said({ ok: true, systems, checks }, 1), said({ ok: true, systems, checks: [] }), said({ ok: true, systems: [], checks }), said({ systems, checks }), said({ ok: true, systems, checks: [{ ...checks[0], ok: false }] }), "console.log('fine')", ""]) {
      expect((await judge(program)).ok).toBe(false);
    }
  });
});

describe("its API", () => {
  it("starts nothing without a verifier, and takes no version from outside", async () => {
    const w = world(() => approaches("none"));
    const call = async (body: object) => {
      const response = await honeRequest({ store: w.store, runner: w.runner, provider: "codex", get: w.get }, new Request("http://local/api/tack/hone", { method: "POST", body: JSON.stringify(body) }));
      return { status: response.status, ...((await response.json()) as { error?: string }) };
    };
    expect(await call({ action: "run", session: "s", target: "a" })).toMatchObject({ status: 400, error: expect.stringContaining("verifier") });
    expect(await call({ action: "submit", run: "a", ok: true, ratio: 9 })).toMatchObject({ status: 400 });
    expect(w.store.list()).toEqual([]);
  });

  it("puts the next run of a target into the session of the last one", async () => {
    const w = world(() => ({ bottleneck: "none", approaches: [] }));
    const start = { action: "run", target: "md/engine", workspace: w.dir, verifierDir: w.verifier, verifierCommand: "node verify.cjs" };
    await w.end((await w.begin()).id);
    const response = await honeRequest({ store: w.store, runner: w.runner, provider: "codex", get: w.get }, new Request("http://local/api/tack/hone", { method: "POST", body: JSON.stringify(start) }));
    const { run } = (await response.json()) as { run: { id: string; sessionId: string } };
    expect(run.sessionId).toBe("s");
    await w.end(run.id);
  });

  it("tells what each agent says and what became of it, newest first", async () => {
    const w = world(({ label }, commit) => {
      if (label.startsWith("scout")) return approaches("lists");
      commit({ speed: 1.2, error: 20 });
      return ready("lists");
    });
    const { id } = await w.begin({ agents: 1 });
    await w.end(id);
    const response = await honeRequest({ store: w.store, runner: w.runner, provider: "codex", get: w.get }, new Request(`http://local/api/tack/hone?run=${encodeURIComponent(id)}`));
    const { log } = (await response.json()) as { log: { agent: string; text: string }[] };
    expect(log.map(({ agent, text }) => `${agent}: ${text}`)).toEqual([
      "r1-1-lists: a +20.0%",
      "review-r1-1-lists: reading for review-r1-1-lists",
      "r1-1-lists: reading for r1-1-lists",
      "r1-1-lists: lists",
      "scout-r1: pairs take 80%",
      "scout-r1: reading for scout-r1",
    ]);
  });

  it("holds each system against itself: none pays for another", () => {
    const at = (dhfr: number, apoa1: number, bace: number) => [
      { name: "dhfr", ratio: dhfr },
      { name: "apoa1", ratio: apoa1 },
      { name: "bace", ratio: bace },
    ];
    expect(better(at(1.1, 1, 1), at(1, 1, 1))).toBe(true);
    expect(better(at(0.995, 1.4, 0.995), at(1, 1, 1))).toBe(true);
    expect(better(at(0.99, 1, 1), at(1, 1, 1))).toBe(false);
    expect(better(at(9, 9, 0.9), at(1, 1, 1))).toBe(false);
  });
});
