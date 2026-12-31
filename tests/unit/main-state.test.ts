/**
 * What the main harness remembers and what it allows: which messages and
 * instructions a native session was told, bindings shared between processes,
 * and the access level a session's engine starts with.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { codexBinary } from "../../packages/codex/src/binary.ts";
import type { Harness, HarnessEvent, Permissions, Session, SessionSpec, Turn } from "../../packages/harness/src/index.ts";
import { MainAdapter } from "../../packages/main/src/adapter.ts";
import { Bindings } from "../../packages/main/src/bindings.ts";
import { CLAUDE_MODELS, apply } from "../../packages/main/src/index.ts";
import { needSandbox, probeSandbox } from "../../packages/codex/src/sandbox.ts";
import { defaultLevel, narrower } from "../../packages/main/src/sandbox.ts";
import { isFatalMessage } from "../../packages/spur/src/loop/errors.ts";
import { HarnessSessions } from "../../packages/main/src/sessions.ts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
function temp(): string {
  const dir = mkdtempSync(join(tmpdir(), "tack-main-state-"));
  dirs.push(dir);
  return dir;
}

const system = (text: string) => ({ role: "system", content: [{ type: "text", text }] }) as never;
const user = (text: string) => ({ role: "user", content: [{ type: "text", text }] }) as never;
const assistant = (text: string) => ({ role: "assistant", content: [{ type: "text", text }] }) as never;

/** An engine whose sessions answer with the next of `turns` (default: completed), after the events a real one emits. */
function engine() {
  const sent: { id: string; message: string }[] = [];
  const opened: { how: "start" | "resume"; spec: SessionSpec }[] = [];
  const turns: (Turn | "dies")[] = [];
  let count = 0;
  const session = (id: string): Session => {
    const listeners = new Set<(event: HarnessEvent) => void>();
    let state: ReturnType<Session["status"]> = "idle";
    return {
      id,
      harness: "fake",
      send: async (message, signal) => {
        if (signal?.aborted) return { status: "interrupted" };
        for (const listener of listeners) listener({ type: "turn.start", sessionId: id });
        const turn = turns.shift() ?? { status: "completed", answer: "ok" };
        if (turn === "dies") {
          state = "failed";
          return { status: "failed", error: "gone" };
        }
        sent.push({ id, message });
        return turn;
      },
      interrupt: async () => {},
      status: () => state,
      on: (listener) => {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      close: async () => void (state = "closed"),
    };
  };
  const harness: Harness = {
    id: "fake",
    start: async (spec) => (opened.push({ how: "start", spec }), session(`n-${++count}`)),
    resume: async (id, spec) => (opened.push({ how: "resume", spec }), session(id)),
    headless: () => {
      throw new Error("unused");
    },
  };
  return { harness, sent, opened, turns };
}

function main(stateDir: string, fake: ReturnType<typeof engine>, permissions: () => Permissions = () => "workspace-write") {
  const sessions = new HarnessSessions({ stateDir, harnesses: { codex: fake.harness, "claude-code": fake.harness }, permissions: async () => permissions(), cwd: () => "/w" });
  const adapter = new MainAdapter({ sessions, models: async () => [{ id: "m" }] });
  const step = async (messages: never[], signal?: AbortSignal) => {
    const chunks: unknown[] = [];
    for await (const chunk of adapter.stream({ provider: "codex", model: "default", messages, sessionId: "s1", signal } as never)) chunks.push(chunk);
    return chunks;
  };
  return { sessions, adapter, step };
}

describe("what a native session is told", () => {
  it("does not send a message again after a turn that failed", async () => {
    const fake = engine();
    const { step, sessions } = main(temp(), fake);
    fake.turns.push({ status: "failed", error: "overloaded" });
    await step([user("do X")]);
    await step([user("do X"), user("and now?")]);
    expect(fake.sent.map(({ message }) => message)).toEqual(["do X", "and now?"]);
    await sessions.close();
  });

  it("sends it again when the engine died before it had it", async () => {
    const fake = engine();
    const { step, sessions } = main(temp(), fake);
    fake.turns.push("dies");
    await step([user("do X")]);
    await step([user("do X"), user("still there?")]);
    expect(fake.sent.map(({ message }) => message)).toEqual(["do X\n\nstill there?"]);
    await sessions.close();
  });

  it("still hands over the conversation when the first turn was stopped before it was sent, also after a restart", async () => {
    const dir = temp();
    const fake = engine();
    const first = main(dir, fake);
    const abort = new AbortController();
    const start = fake.harness.start;
    fake.harness.start = async (spec) => (abort.abort(), start(spec));
    const earlier = [user("hi"), assistant("hello"), user("do X")];
    await first.step(earlier, abort.signal);
    await first.sessions.close();
    const second = main(dir, fake);
    await second.step(earlier);
    await second.step([...earlier, assistant("ok"), user("more")]);
    expect(fake.opened.map(({ how }) => how)).toEqual(["start", "resume"]);
    expect(fake.sent.map(({ message }) => message)).toEqual(["Conversation so far (you are joining it now):\n\nUser: hi\n\nAssistant: hello\n\n---\n\ndo X", "more"]);
    await second.sessions.close();
  });

  it("tells a session its changed instructions once, and restarts its engine with them", async () => {
    const fake = engine();
    const { step, sessions } = main(temp(), fake);
    const one = [user("a"), assistant("ok"), user("b")];
    await step([system("Normal."), user("a")]);
    await step([system("Plan mode."), ...one]);
    await step([system("Plan mode."), ...one, assistant("ok"), user("c")]);
    expect(fake.opened.map(({ how, spec }) => [how, spec.instructions])).toEqual([["start", "Normal."], ["resume", "Plan mode."]]);
    const [first, second, third] = fake.sent.map(({ message }) => message);
    expect([first, third]).toEqual(["a", "c"]);
    expect(second).toContain("<instructions>\nPlan mode.\n</instructions>");
    expect(second!.endsWith("\n\nb")).toBe(true);
    await sessions.close();
  });

  it("goes on from the last answer when the conversation was rewritten, and with a binding of an older Tack", async () => {
    const dir = temp();
    writeFileSync(join(dir, "sessions.json"), JSON.stringify({ s1: { engine: "codex", nativeId: "old" } }));
    const fake = engine();
    const { step, sessions } = main(dir, fake);
    await step([user("a"), assistant("ok"), user("b")]);
    await step([user("summary of a and b"), assistant("ok"), user("c")]);
    expect(fake.sent).toEqual([{ id: "old", message: "b" }, { id: "old", message: "c" }]);
    await sessions.close();
  });

  it("declares text input for every model, so DSH turns images into text", async () => {
    const { adapter } = main(temp(), engine());
    expect((await adapter.listModels("codex")).map((model) => model.inputModalities)).toEqual([["text"], ["text"]]);
    expect(await adapter.resolveModel("codex", "unlisted")).toEqual({ provider: "codex", id: "unlisted", name: "unlisted", inputModalities: ["text"] });
  });
});

describe("bindings", () => {
  it("keeps what another process wrote", async () => {
    const file = join(temp(), "sessions.json");
    const [a, b] = [new Bindings(file), new Bindings(file)];
    await Promise.all(Array.from({ length: 20 }, (_, i) => (i % 2 === 0 ? a : b).put(`s${i}`, { engine: "codex", nativeId: `n${i}` })));
    expect(Object.keys(JSON.parse(readFileSync(file, "utf8")) as object)).toHaveLength(20);
    expect(a.get("s1")?.nativeId).toBe("n1");
    expect(readdirSync(join(file, ".."))).toEqual(["sessions.json"]);
  });

  it("drops bindings unused for 60 days; one without a date starts counting now", async () => {
    const file = join(temp(), "sessions.json");
    const ago = (days: number) => new Date(Date.now() - days * 86_400_000).toISOString();
    writeFileSync(file, JSON.stringify({ old: { engine: "codex", nativeId: "1", usedAt: ago(61) }, recent: { engine: "codex", nativeId: "2", usedAt: ago(59) }, undated: { engine: "codex", nativeId: "3" } }));
    await new Bindings(file).put("new", { engine: "codex", nativeId: "4" });
    const left = JSON.parse(readFileSync(file, "utf8")) as Record<string, { usedAt: string }>;
    expect(Object.keys(left)).toEqual(["recent", "undated", "new"]);
    expect(Date.now() - Date.parse(left.undated!.usedAt)).toBeLessThan(60_000);
  });

  it("breaks the lock of a process that died, and names a file it cannot read", async () => {
    const file = join(temp(), "sessions.json");
    writeFileSync(`${file}.lock`, "");
    utimesSync(`${file}.lock`, new Date(0), new Date(0));
    await new Bindings(file).put("s", { engine: "codex", nativeId: "1" });
    expect(existsSync(`${file}.lock`)).toBe(false);
    writeFileSync(file, "{");
    expect(() => new Bindings(file).get("s")).toThrow(file);
  });
});

describe("access level", () => {
  it("restarts the engine when the session's level changes", async () => {
    const fake = engine();
    let level: Permissions = "workspace-write";
    const { step, sessions } = main(temp(), fake, () => level);
    await step([user("a")]);
    level = "read-only";
    await step([user("a"), assistant("ok"), user("b")]);
    expect(fake.opened.map(({ how, spec }) => [how, spec.permissions])).toEqual([["start", "workspace-write"], ["resume", "read-only"]]);
    await sessions.close();
  });

  it("is the narrower of the row and the session", () => {
    expect(narrower("full", "read-only")).toBe("read-only");
    expect(narrower("workspace-write", "full")).toBe("workspace-write");
    expect(narrower("read-only", "workspace-write")).toBe("read-only");
  });

  it.each([
    ["full", "read-only", "read-only"],
    ["read-only", "danger-full-access", "read-only"],
    ["workspace-write", "danger-full-access", "workspace-write"],
  ] as const)("a row at %s and a session at %s give Claude Code's CLI %s", async (row, mode, expected) => {
    const dir = temp();
    const argv = join(dir, "argv");
    writeFileSync(join(dir, "claude"), `#!${process.execPath}\nrequire("node:fs").writeFileSync(${JSON.stringify(argv)}, JSON.stringify(process.argv));\n`, { mode: 0o755 });
    let adapter: MainAdapter | undefined;
    const session = { header: { cwd: dir } };
    const services: Record<string, unknown> = { sandboxPolicy: { resolve: (request: { session?: unknown }) => ({ mode: request.session === session ? mode : "danger-full-access" }) } };
    let stop: (() => void | Promise<void>) | undefined;
    apply(
      { llm: { registerAdapter: (_: string[], made: MainAdapter) => ((adapter = made), () => {}) }, tools: { schemas: () => [] }, agents: { get: () => ({ session }) }, get: (name: string) => services[name], effect: (run: () => () => void) => void (stop = run()) } as never,
      { stateDir: join(dir, "state"), permissions: row, claudeBinary: join(dir, "claude") },
    );
    for await (const _ of adapter!.stream({ provider: "claude-code", model: "default", messages: [user("hi")], sessionId: "s1" } as never)) void _;
    await stop!();
    const flags = (JSON.parse(readFileSync(argv, "utf8")) as string[]).join(" ");
    expect(flags).not.toContain("plan");
    expect(flags.includes("Read,Grep,Glob")).toBe(expected === "read-only");
    expect(flags.includes('"allowUnsandboxedCommands":false')).toBe(expected === "workspace-write");
  });
});

describe("sandbox probe", () => {
  /** A `codex` (run by Node) that ends the way a machine makes it. */
  const codex = (body: string): string => {
    const file = join(temp(), "codex.cjs");
    writeFileSync(file, body);
    return file;
  };

  it("runs on the installed Codex, and is not mistaken for a refusal when the command is wrong", async () => {
    const probe = await probeSandbox(codexBinary());
    // A CI container may refuse the sandbox; the command line itself must be one this Codex knows.
    expect(probe.state === "unknown" ? probe.reason : "understood").toBe("understood");
  });

  it("tells a refused sandbox from a check that did not run", async () => {
    const refused = codex('process.stderr.write("WARNING: stale temp dirs\\nbwrap: No permissions to create a new namespace\\n"); process.exit(1)');
    expect(await probeSandbox(refused)).toEqual({ state: "refused", reason: "bwrap: No permissions to create a new namespace" });
    expect(await probeSandbox(codex('process.stderr.write("error: unexpected argument"); process.exit(2)'))).toEqual({ state: "unknown", reason: "error: unexpected argument" });
    expect(await probeSandbox(codex("setInterval(() => {}, 1000)"), 300)).toEqual({ state: "unknown", reason: "no answer within 0.3 s" });
  });

  it("starts no agent that may only read where nothing it runs could start, and Spur stops for it instead of blocking items", async () => {
    await expect(needSandbox(async () => ({ state: "unknown", reason: "no answer" }))).resolves.toBeUndefined();
    const refused = await needSandbox(async () => ({ state: "refused", reason: "bwrap: no" })).catch((error: unknown) => error);
    expect(String(refused)).toContain("bwrap: no");
    expect(isFatalMessage(String(refused))).toBe(true);
  });

  it("gives up the sandbox only where the machine refuses it, and says why", () => {
    const said: string[] = [];
    const warn = (message: string) => void said.push(message);
    expect(defaultLevel({ state: "works" }, warn)).toBe("workspace-write");
    expect(said).toEqual([]);
    expect(defaultLevel({ state: "refused", reason: "bwrap: no" }, warn)).toBe("full");
    expect(defaultLevel({ state: "unknown", reason: "bad usage" }, warn)).toBe("workspace-write");
    expect(said).toEqual([expect.stringContaining("bwrap: no"), expect.stringContaining("bad usage")]);
  });
});

describe("Claude models", () => {
  it("lists the current family", () => {
    expect(CLAUDE_MODELS.map(({ id }) => id)).toEqual(["claude-fable-5-2", "claude-opus-5-6", "claude-sonnet-5-6", "claude-haiku-5-5"]);
  });
});

describe("state directory", () => {
  it("is in the Tack home when the row sets none, as when a profile's override replaces the row's config", async () => {
    const home = temp();
    const before = process.env.TACK_HOME;
    process.env.TACK_HOME = home;
    try {
      apply({ llm: { registerAdapter: () => () => {} }, tools: {}, agents: { get: () => undefined }, get: () => undefined, on: () => {} } as never, { permissions: "read-only" });
    } finally {
      if (before === undefined) delete process.env.TACK_HOME;
      else process.env.TACK_HOME = before;
    }
    expect(readdirSync(home)).toEqual(["tack-main"]);
  });
});
