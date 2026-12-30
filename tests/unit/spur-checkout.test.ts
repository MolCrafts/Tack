/**
 * Where a run works, whatever directory its session is in: the project's root
 * and not a subdirectory, one run at a time where two would share branches, the
 * GPUs a person names, and as many agents as the provider can tell about. The
 * plugin is mounted on stand-ins; molq is a script that writes down its calls.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkoutOf, clash } from "../../packages/spur/src/checkout.ts";
import { apply } from "../../packages/spur/src/index.ts";
import { reportsTraffic } from "../../packages/spur/src/loop/throttle.ts";
import { happy, ITEM, runSpur } from "../spur-loop.ts";
import { Journal } from "../../packages/spur/src/loop/journal.ts";

const dirs: string[] = [];
const before = { ...process.env };
afterEach(() => {
  process.env = { ...before };
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function scratch(): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "spur-checkout-")));
  dirs.push(dir);
  return dir;
}

/** A repository on `dev` with a linked worktree on `other`. */
function repo() {
  const dir = scratch();
  const root = join(dir, "engine");
  const linked = join(dir, "linked");
  mkdirSync(join(root, "src", "deep"), { recursive: true });
  const git = (...args: string[]) => execFileSync("git", ["-C", root, "-c", "user.name=t", "-c", "user.email=t@t", ...args], { stdio: "pipe" });
  git("init", "-q", "-b", "dev");
  // The run commits under the name the checkout has.
  for (const [key, value] of [["user.name", "t"], ["user.email", "t@t"]] as const) git("config", key, value);
  git("commit", "-q", "--allow-empty", "-m", "one");
  git("worktree", "add", "-q", "-b", "other", linked);
  return { root, linked, sub: join(root, "src", "deep") };
}

/** The `spur_run` tool and the first thing its loop asks. Every agent fails, so nothing goes further. */
function plugin(home: string, config: object = {}) {
  process.env.TACK_HOME = home;
  const said = join(home, "molq.log");
  const molq = join(home, "molq");
  writeFileSync(molq, `#!/bin/sh\necho "$*" >> ${said}\necho '{"ok":true,"result":{"value":"box","snapshots":[]}}'\n`);
  chmodSync(molq, 0o755);
  writeFileSync(join(home, "compute.json"), JSON.stringify({ molq }));
  let run: { execute(args: unknown, exec: unknown): Promise<{ text: string; runId: string }> } | undefined;
  let handler: ((request: Request) => Promise<Response>) | undefined;
  let asked = Promise.withResolvers<string>();
  const listeners = new Map<string, ((...args: unknown[]) => void)[]>();
  const agent = (cwd: string) => ({ id: "s", session: { id: "s", append: () => undefined, header: { cwd } } });
  let last = agent(home);
  const ctx = {
    on: (event: string, listener: (...args: unknown[]) => void) => (listeners.set(event, [...(listeners.get(event) ?? []), listener]), () => undefined),
    get: (name: string) => (name === "sessionController" ? { resolveAgent: async () => ({ agent: last }) } : name === "subagents" ? { list: () => ["codex", "rein"] } : undefined),
    inject: (names: string[], callback: (web: unknown) => void) => {
      if (names.join() === "connection") callback({ effect: (work: () => unknown) => void work(), connection: { fetch: { register: (route: { fetch: typeof handler }) => ((handler = route.fetch), () => undefined) } } });
    },
    effect: () => undefined,
    logger: { warn: () => undefined, info: () => undefined },
    workflowEngine: { start: ({ args }: { args: { prompt: string } }) => {
      const ended = Promise.withResolvers<object>();
      asked.resolve(args.prompt);
      return { id: "x", result: ended.promise, cancel: () => ended.resolve({ stopReason: "cancelled", agentsStarted: 1 }), dispose: async () => undefined };
    } },
    tools: { register: (given: typeof run) => ((run = given), () => undefined) },
  };
  apply(ctx as never, { persist: false, ...config });
  const stop = new AbortController();
  const start = (cwd: string, args: object, more: object = {}) => run!.execute({ args, background: false, ...more }, { agent: (last = agent(cwd)), signal: stop.signal });
  const post = async (body: object) => (await handler!(new Request("http://h/api/tack/spur", { method: "POST", body: JSON.stringify(body) }))).json() as Promise<{ runId: string; error?: string }>;
  /** The prompt of the next agent asked. */
  const next = async () => {
    const prompt = await asked.promise;
    asked = Promise.withResolvers<string>();
    return prompt;
  };
  return { start, post, next, stop: () => stop.abort(), molq: () => (existsSync(said) ? readFileSync(said, "utf8") : "") };
}

const LOCAL = { target: "x", compute: { enabled: false } };

describe("the checkout of a run", () => {
  it("is the project's root wherever the session is, with a key of its own", () => {
    const { root, linked, sub } = repo();
    expect(checkoutOf(sub)).toEqual(checkoutOf(root));
    expect(checkoutOf(sub)).toMatchObject({ root, name: "engine", key: expect.stringMatching(/^[0-9a-f]{8}$/) });
    expect(checkoutOf(linked)).toMatchObject({ root: linked, common: checkoutOf(root).common });
    expect(checkoutOf(linked).key).not.toBe(checkoutOf(root).key);
    const plain = scratch();
    expect(checkoutOf(plain)).toMatchObject({ root: plain, common: plain });
  });

  it("takes a second run only where the two share neither files nor branches", () => {
    const at = (root: string, target: string, prefix: string, common = "/r/.git") => ({ root, common, target, prefix });
    const first = at("/r", "dev", "spur/");
    expect(clash(first, at("/r", "next", "b/"))).toBe(true);
    expect(clash(first, at("/w", "dev", "b/"))).toBe(true);
    // Both would merge on spur/merge-queue.
    expect(clash(first, at("/w", "next", "spur/"))).toBe(true);
    expect(clash(first, at("/w", "next", "b/"))).toBe(false);
    expect(clash(first, at("/r2", "dev", "spur/", "/r2/.git"))).toBe(false);
  });

  it("keeps what the run leaves on disk in the root, and a second run in a subdirectory out", async () => {
    const { root, linked, sub } = repo();
    const t = plugin(scratch());
    const first = t.start(sub, LOCAL);
    const prompt = await t.next();
    expect(prompt).toContain(`/tmp/tack-work/x-${checkoutOf(root).key}/<slug>/`);
    expect([existsSync(join(root, ".tack", "spur")), existsSync(join(sub, ".tack"))]).toEqual([true, false]);
    await expect(t.start(root, LOCAL)).rejects.toThrow("is already at work in");
    await expect(t.start(linked, { ...LOCAL, target_branch: "dev" })).rejects.toThrow("is already at work in");
    t.stop();
    await first;
  });
});

describe("the GPUs of a run", () => {
  it("are set in molq when it starts, and when it is carried on only by whoever names a number", async () => {
    const { root } = repo();
    const t = plugin(scratch(), { persist: true, resumeOnStart: false });
    const budgets = () => [...t.molq().matchAll(/config\.set .*?"value":(\d+)/g)].map((line) => Number(line[1]));
    const first = t.start(root, { target: "x" }, { gpu_budget: 3 });
    await t.next();
    expect(budgets()).toEqual([3]);
    t.stop();
    const { runId } = await first;
    const same = await t.post({ action: "resume", run: runId });
    await t.next();
    expect(budgets()).toEqual([3]);
    await t.post({ action: "cancel", run: same.runId });
    // It is over a moment after it was cancelled.
    let other = await t.post({ action: "resume", run: same.runId, gpu_budget: 1 });
    for (let i = 0; i < 50 && other.error !== undefined; i += 1) {
      await new Promise((later) => setTimeout(later, 20));
      other = await t.post({ action: "resume", run: same.runId, gpu_budget: 1 });
    }
    await t.next();
    expect(budgets()).toEqual([3, 1]);
    await t.post({ action: "cancel", run: other.runId });
  });
});

describe("how many agents a run starts with", () => {
  it("is all of them where the provider does not say how its model requests went", async () => {
    expect([reportsTraffic("codex"), reportsTraffic("claude-code"), reportsTraffic("spawn")]).toEqual([true, false, false]);
    const items = Array.from({ length: 6 }, (_, i) => ({ ...ITEM, slug: `item-${i}` }));
    const most = async (deps: Parameters<typeof runSpur>[2]) => {
      let [now, peak] = [0, 0];
      await runSpur({ agents: 6, max_waves: 1 }, async (prompt, label) => {
        now += 1;
        peak = Math.max(peak, now);
        await new Promise((later) => setTimeout(later, 5));
        now -= 1;
        return happy({}, items as never)(prompt, label);
      }, deps);
      return peak;
    };
    expect(await most({})).toBe(6);
    expect(await most({ traffic: () => ({ served: 0, lost: 0 }) })).toBeLessThan(6);
  });
});

describe("the journal of an old run", () => {
  it("is still read", () => {
    const journal = Journal.open("old");
    journal.write({ e: "closed", upto: 0, sightings: {}, proposed: [], regressions: [] });
    expect(journal.past().owed).toEqual([]);
  });
});
