/** The spur loop as the plugin runs it, with stubbed agents that answer by label. */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { FLUSH_MS } from "../packages/spur/src/loop/demand.ts";
import { assertObjectJsonSchema } from "@deepseek-ai/dsh-tools";
import type { Backlog } from "../packages/spur/src/backlog/backlog.ts";
import { local } from "../packages/spur/src/backlog/local.ts";
import type { AgentCall } from "../packages/spur/src/core/engine.ts";
import { apply, type Fact, noFacts } from "../packages/spur/src/facts.ts";
import type { Repository } from "../packages/spur/src/loop/git.ts";
import { Journal } from "../packages/spur/src/loop/journal.ts";
import type { LoopDeps } from "../packages/spur/src/loop/run.ts";
import { runLoop } from "../packages/spur/src/loop/loop.ts";
import { type Args, readSettings } from "../packages/spur/src/loop/settings.ts";
import type { Finisher } from "../packages/spur/src/loop/finish.ts";
import type { Trunk } from "../packages/spur/src/loop/trunk.ts";
import type { ClusterStatus } from "../packages/spur/src/loop/throttle.ts";
import type { Message } from "../packages/spur/src/loop/types.ts";

export type Reply = (prompt: string, label: string) => unknown;

/** What the loop returns, as the tests read it. */
export interface Value {
  report?: string;
  status: string;
  landed: string[];
  blocked: { slug: string; why: string }[];
  unfinished: { slug: string; attempt: number }[];
  handed_over: { slug: string; why: string }[];
  proposed: string[];
  agents_used: number;
}

/** Finds nothing on disk that an item left. */
export const NOTHING_LEFT: Finisher = {
  finish: async () => ({ done: [], left: [] }),
  untracked: async () => new Set(),
  sweep: async () => ({ removed: [], left: [] }),
  kept: async () => [],
  place: async (_, slug) => `/w/${slug}`,
  vacate: async () => undefined,
};

/** The settings of a run whose machine has a molq without a default cluster. */
export const settingsOf = (args?: Args, checkout = { name: "engine", key: "0a1b2c3d" }) => readSettings(args, { command: "molq" }, checkout);

/** The effort is said unless a test leaves it open: then the chief looks at the project first. */
export async function runSpur(args: Args, reply: Reply, { conversations = false, backlog, journal = Journal.open("test"), cwd, repository = NO_GIT, stop, signal = new AbortController().signal, ending = new AbortController().signal, cancel = () => undefined, finisher = NOTHING_LEFT, trunk, receive, traffic, clusterLoad, runtime, onCall, onFact, impatient = false, devices = async () => ({ device: true, toolchain: true }) }: { stop?: LoopDeps["stop"]; devices?: LoopDeps["devices"]; runtime?: LoopDeps["runtime"]; onCall?(call: AgentCall): void; onFact?(fact: Fact): void; conversations?: boolean; backlog?: Backlog; journal?: Journal; cwd?: string; repository?: Repository; signal?: AbortSignal; ending?: AbortSignal; cancel?: (reason: string) => void; finisher?: Finisher; trunk?: Trunk; receive?: (listener: (message: Message) => string) => void; traffic?: () => { served: number; lost: number }; clusterLoad?: () => Promise<Record<string, ClusterStatus>>; impatient?: boolean } = {}) {
  const calls: { label: string; prompt: string; opts: AgentCall }[] = [];
  const logs: string[] = [];
  const pauses: number[] = [];
  const facts = noFacts();
  let clock = Date.UTC(2026, 11, 25);
  const own = cwd === undefined ? mkdtempSync(join(tmpdir(), "spur-loop-")) : undefined;
  const value = await runLoop(
    {
      runId: "test",
      signal,
      ending,
      cancel,
      receive: (listener) => void receive?.(listener),
      phase: () => undefined,
      log: (line) => void logs.push(line),
      fact: (fact) => (onFact?.(fact), apply(facts, fact, new Date((clock += 1000)).toISOString())),
      call: async (request) => {
        calls.push({ label: request.label, prompt: request.prompt, opts: request });
        // An agent that goes on in a conversation stays in it.
        if (conversations) request.started?.({ child: request.resume?.child ?? request.label, engine: request.by ?? "" });
        // The engine refuses a schema outside its subset, and the item is lost.
        assertObjectJsonSchema(request.schema);
        onCall?.(request);
        const answer = await reply(request.prompt, request.label);
        const finished = request.label.startsWith("impl-") && (answer as { status?: string } | null)?.status === "green";
        return finished ? { ...EVIDENCE, ...(answer as object) } : answer;
      },
    },
    {
      settings: readSettings({ effort: { code: "high" }, ...args }, { command: "molq", cluster: "lavas" }, { name: "engine", key: "0a1b2c3d" }),
      journal,
      stop,
      runtime,
      cwd: cwd ?? own!,
      repository,
      devices,
      backlog: backlog ?? local,
      finisher,
      measures: () => undefined,
      ...(trunk && { trunk: () => trunk }),
      traffic,
      clusterLoad,
      wait: async (ms, until) => {
        // How long an ending run waits for its steps, which ends when they are done; no test waits for the clock.
        if (until !== signal && !impatient) return new Promise((_, stop) => until.addEventListener("abort", () => stop(new Error("not needed any more")), { once: true }));
        pauses.push(ms);
        // A shared backlog takes real time; the end of a run gives up on it only after a while without progress, also on a busy machine.
        await new Promise((next) => setTimeout(next, !backlog ? 0 : ms === FLUSH_MS ? 10_000 : 150));
        signal.throwIfAborted();
      },
    },
  ).finally(() => own !== undefined && rmSync(own, { recursive: true, force: true }));
  return { value: value as Value, calls, logs, pauses, facts, labels: calls.map((c) => c.label) };
}

/** Git cannot say: the loop goes by what the agents report. */
export const NO_GIT: Repository = { contains: async () => undefined, changed: async () => undefined, current: async () => undefined, head: async () => undefined, preflight: async () => undefined };

export const ITEM: Record<"slug" | "kind" | "title" | "acceptance" | "benchmark", string> & { area?: string; backends?: string[] } = { slug: "df-mp2", kind: "capability", title: "DF-MP2", acceptance: "E within 1e-8", benchmark: "water" };

export const drive = (backend: string, entry = true) => ({ backend, entry_point: "atomiverse run mp2.toml", public: entry, command: "atomiverse run mp2.toml", action: "DF-MP2 on water", state: "E within 1e-8", path: `/ev/df-mp2/${backend}.log` });
/** A worker that finished has driven the public entry point, unless a test says otherwise. */
export const EVIDENCE = { evidence: [drive("cpu"), drive("cuda")] };
/** Nothing holds the branch up, and both backends are fast enough. */
export const REVIEWED = {
  status: "green", summary: "sound", tests_ok: true, problems: [], suggestions: [], test_commands: "ctest -R dfmp2", t_oracle_s: 8, oracle_threads: 8,
  backends: [
    { backend: "cpu", built: true, ran: true, t_s: 4, threads: 8 },
    { backend: "cuda", built: true, ran: true, t_s: 1 },
  ],
};

/** What a lead is asked to rule on. */
export const mattersOf = (prompt: string): { id: string; kind: string; text: string }[] => [...prompt.matchAll(/^MATTER (\S+) \((\w+)\): (.*)$/gm)].map(([, id, kind, text]) => ({ id: id!, kind: kind!, text: text! }));

export function happy(overrides: Record<string, (prompt: string) => unknown> = {}, census = [ITEM]): Reply {
  let waves = 0;
  return (prompt, label) => {
    const key = Object.keys(overrides).find((prefix) => label.startsWith(prefix));
    if (key) return overrides[key]!(prompt);
    if (label.startsWith("review")) return REVIEWED;
    if (label.startsWith("chief-")) return { summary: "all well", findings: [], regressions: [], report: "all well" };
    if (label.startsWith("census")) return { gaps_remaining: waves++ === 0 ? 1 : 0, items: waves === 1 ? census : [], summary: "" };
    if (label.startsWith("impl")) return { status: "green", summary: "", branch: "spur/df-mp2" };
    if (label.startsWith("repair")) return { status: "green", summary: "" };
    // The lead lets everything go on, and approves what nothing is held against; the rest is decided.
    if (label.startsWith("lead-")) return { rulings: mattersOf(prompt).map(({ id, kind, text }) => ({ id, decision: kind === "merge" ? (text.includes("HELD AGAINST IT: nothing") ? "accept" : "give_up") : kind === "stuck" ? "give_up" : "go_on", text: "" })) };
    if (label.startsWith("deliver")) return { status: "ok", summary: "", merged: ["df-mp2"], failed: [] };
    return { status: "ok", summary: "" };
  };
}
