/** The spur loop as the plugin runs it, with stubbed agents that answer by label. */
import { FLUSH_MS } from "../packages/spur/src/loop/demand.ts";
import { assertObjectJsonSchema } from "@deepseek-ai/dsh-tools";
import type { Backlog } from "../packages/spur/src/backlog/backlog.ts";
import type { AgentCall } from "../packages/spur/src/core/engine.ts";
import { apply, noFacts } from "../packages/spur/src/facts.ts";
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

/** The effort is said unless a test leaves it open: then the chief looks at the project first. */
export async function runSpur(args: Args, reply: Reply, { conversations = false, backlog, journal = Journal.open("test"), cwd, repository = NO_GIT, signal = new AbortController().signal, ending = new AbortController().signal, cancel = () => undefined, finisher, trunk, receive, traffic, clusterLoad, runtime, onCall, impatient = false }: { runtime?: LoopDeps["runtime"]; onCall?(call: AgentCall): void; conversations?: boolean; backlog?: Backlog; journal?: Journal; cwd?: string; repository?: Repository; signal?: AbortSignal; ending?: AbortSignal; cancel?: (reason: string) => void; finisher?: Finisher; trunk?: Trunk; receive?: (listener: (message: Message) => string) => void; traffic?: () => { served: number; lost: number }; clusterLoad?: () => Promise<Record<string, ClusterStatus>>; impatient?: boolean } = {}) {
  const calls: { label: string; prompt: string; opts: AgentCall }[] = [];
  const logs: string[] = [];
  const pauses: number[] = [];
  const facts = noFacts();
  let clock = Date.UTC(2026, 11, 25);
  const value = await runLoop(
    {
      runId: "test",
      signal,
      ending,
      cancel,
      receive: (listener) => void receive?.(listener),
      phase: () => undefined,
      log: (line) => void logs.push(line),
      fact: (fact) => apply(facts, fact, new Date((clock += 1000)).toISOString()),
      decide: () => Promise.reject(new Error("the loop asks through call")),
      call: async (request) => {
        calls.push({ label: request.label, prompt: request.prompt, opts: request });
        // An agent that goes on in a conversation stays in it.
        if (conversations) request.started?.({ child: request.resume?.child ?? request.label, engine: request.by ?? "" });
        // The engine refuses a schema outside its subset, and the item is lost.
        assertObjectJsonSchema(request.schema);
        onCall?.(request);
        return reply(request.prompt, request.label);
      },
    },
    {
      // Most tests are about the steps of the long way, or do not care; spur-short.test.ts has the way that is taken by default.
      settings: readSettings({ speed_beside: false, effort: { code: "high" }, ...args }, { command: "molq", cluster: "lavas" }, { name: "engine", key: "0a1b2c3d" }),
      journal,
      ...(runtime && { runtime }),
      ...(cwd !== undefined && { cwd }),
      repository,
      ...(backlog && { backlog }),
      ...(finisher && { finisher }),
      ...(trunk && { trunk: () => trunk }),
      ...(traffic && { traffic }),
      ...(clusterLoad && { clusterLoad }),
      wait: async (ms, until) => {
        // How long an ending run waits for its steps, which ends when they are done; no test waits for the clock.
        if (until !== signal && !impatient) return new Promise((_, stop) => until.addEventListener("abort", () => stop(new Error("not needed any more")), { once: true }));
        pauses.push(ms);
        // A shared backlog takes real time; the end of a run gives up on it only after a while without progress, also on a busy machine.
        await new Promise((next) => setTimeout(next, !backlog ? 0 : ms === FLUSH_MS ? 10_000 : 150));
        signal.throwIfAborted();
      },
    },
  );
  return { value: value as Value, calls, logs, pauses, facts, labels: calls.map((c) => c.label) };
}

/** Git cannot say: the loop goes by what the agents report. */
export const NO_GIT: Repository = { contains: async () => undefined, changed: async () => undefined, head: async () => undefined };

export const ITEM: Record<"slug" | "kind" | "title" | "acceptance" | "benchmark", string> & { area?: string; backends?: string[] } = { slug: "df-mp2", kind: "capability", title: "DF-MP2", acceptance: "E within 1e-8", benchmark: "water" };

export const drive = (backend: string, entry = true) => ({ backend, entry_point: "atomiverse run mp2.toml", public: entry, command: "atomiverse run mp2.toml", action: "DF-MP2 on water", state: "E within 1e-8", path: `/ev/df-mp2/${backend}.log` });
/** What a verifier that drove the public entry point reports, unless a test says otherwise. */
export const EVIDENCE = { evidence: [drive("cpu"), drive("cuda")], negative_control: { command: "ctest -R dfmp2", broke: "sign of K", failed: true } };

/** What a lead is asked to rule on. */
export const mattersOf = (prompt: string): { id: string; kind: string; text: string }[] => [...prompt.matchAll(/^MATTER (\S+) \((\w+)\): (.*)$/gm)].map(([, id, kind, text]) => ({ id: id!, kind: kind!, text: text! }));

export function happy(overrides: Record<string, (prompt: string) => unknown> = {}, census = [ITEM]): Reply {
  let waves = 0;
  return (prompt, label) => {
    const answer = reply(prompt, label);
    return label.startsWith("verify-") && answer !== null ? { ...EVIDENCE, ...(answer as object) } : answer;
  };
  function reply(prompt: string, label: string): unknown {
    const key = Object.keys(overrides).find((prefix) => label.startsWith(prefix));
    if (key) return overrides[key]!(prompt);
    if (label === "bootstrap")
      return {
        status: "ok", summary: "", branch: "dev",
        backends: [{ name: "cpu", toolchain: true, device: true }, { name: "cuda", toolchain: true, device: false, remote: true }],
      };
    if (label.startsWith("review")) return { summary: "sound", problems: [], suggestions: [] };
    if (label.startsWith("recheck")) return { status: "green", summary: "", problems: [], full_check: false };
    if (label.startsWith("confirm")) return { status: "green", summary: "", evidence: EVIDENCE.evidence, problems: [] };
    if (label.startsWith("chief-")) return { summary: "all well", findings: [], regressions: [], report: "all well" };
    if (label.startsWith("census")) return { gaps_remaining: waves++ === 0 ? 1 : 0, items: waves === 1 ? census : [], summary: "" };
    if (label.startsWith("research")) return { status: "ok", algorithm: "DF", oracle_files: "pyscf/mp/dfmp2.py", plan: "p" };
    if (label.startsWith("impl")) return { status: "green", summary: "", worktree_path: "/w/df", branch: "spur/df-mp2" };
    if (label.startsWith("port") || label.startsWith("simplify") || label.startsWith("revert") || label.startsWith("repair")) return { status: "green", summary: "" };
    if (label.startsWith("verify"))
      return {
        status: "green", summary: "", test_commands: "ctest -R dfmp2", t_oracle_s: 8, oracle_threads: 8,
        backends: [
          { backend: "cpu", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 4, threads: 8 },
          { backend: "cuda", built: true, ran: true, tests_ok: true, accuracy_ok: true, t_s: 1 },
        ],
      };
    if (label.startsWith("optimize")) return { status: "green", summary: "", committed: true, commit: "abc", accuracy_ok: true, t_before_s: 4, t_after_s: 3, backend: "cpu" };
    // The lead lets everything go on, and approves what nothing is held against; the rest is decided.
    if (label.startsWith("lead-")) return { rulings: mattersOf(prompt).map(({ id, kind, text }) => ({ id, decision: kind !== "merge" ? "go_on" : text.includes("HELD AGAINST IT: nothing") ? "accept" : "give_up", text: "" })) };
    if (label.startsWith("decide")) return { decision: "give_up", text: "not worth another attempt" };
    if (label.startsWith("deliver")) return { status: "ok", summary: "", merged: ["df-mp2"], failed: [] };
    return { status: "ok", summary: "" };
  }
}

