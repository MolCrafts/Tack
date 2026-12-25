/**
 * The one process runner (packages/devkit/src/process.ts) and its two
 * wrappers: what a timeout and an abort stop, what a daemon does to the
 * result, and how output is bounded.
 */
import { afterEach, describe, expect, it } from "@rstest/core";
import { tmpdir } from "node:os";
import { runProcess, sessionExists } from "../../packages/devkit/src/index.ts";
import { exec, run } from "../../packages/superagent/src/util/exec.ts";
import { command } from "../../packages/autodev/src/core/process.ts";

const cwd = tmpdir();
const daemons: number[] = [];
afterEach(() => {
  for (const pid of daemons.splice(0)) if (alive(pid)) process.kill(pid, "SIGKILL");
});

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function gone(pid: number): Promise<boolean> {
  for (let i = 0; i < 40 && alive(pid); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  return !alive(pid);
}

const took = async <T>(work: Promise<T>): Promise<{ value: T; ms: number }> => {
  const start = Date.now();
  return { value: await work, ms: Date.now() - start };
};

describe("runProcess", () => {
  it("ends the whole process group on a timeout", async () => {
    const { value, ms } = await took(runProcess(["bash", "-c", "sleep 30 & echo $!; wait"], { cwd, timeoutMs: 400 }));
    expect(value.stopped).toBe("timeout");
    expect(ms).toBeLessThan(3000);
    expect(await gone(Number(value.stdout))).toBe(true);
  });

  it("kills what ignores SIGTERM, after a moment", async () => {
    const { value, ms } = await took(runProcess(["bash", "-c", "trap '' TERM; while :; do sleep 0.2; done"], { cwd, timeoutMs: 200 }));
    expect(value).toMatchObject({ code: null, stopped: "timeout" });
    expect(ms).toBeLessThan(6000);
  });

  it("returns when the program exits, and leaves the daemon it started running", async () => {
    const { value, ms } = await took(runProcess(["bash", "-c", "sleep 30 & echo $!"], { cwd, timeoutMs: 5000 }));
    const pid = Number(value.stdout);
    daemons.push(pid);
    expect(value).toMatchObject({ code: 0, stderr: "" });
    expect(value.stopped).toBeUndefined();
    expect(ms).toBeLessThan(3000);
    expect(alive(pid)).toBe(true);
  });

  it("keeps everything a program wrote just before it exited, within the limit", async () => {
    const all = await runProcess(["seq", "1", "100000"], { cwd });
    expect(all.stdout.endsWith("\n100000\n")).toBe(true);
    const cut = await runProcess(["bash", "-c", "seq 1 100000; seq 1 100000 >&2"], { cwd, maxOutput: 100 });
    expect(cut.code).toBe(0);
    expect(cut.stdout).toHaveLength(100);
    expect(cut.stdout.startsWith("1\n2\n")).toBe(true);
    expect(cut.stderr.endsWith("\n100000\n")).toBe(true);
    expect((await runProcess(["yes"], { cwd, maxOutput: 1000, killOnOverflow: true })).stopped).toBe("overflow");
  });

  it("rejects when the program cannot start, or with the reason it was already aborted for", async () => {
    await expect(runProcess(["/no/such/program"], { cwd })).rejects.toThrow("ENOENT");
    await expect(runProcess(["true"], { cwd, signal: AbortSignal.abort(new Error("not any more")) })).rejects.toThrow("not any more");
  });
});

describe("its wrappers", () => {
  it("superagent's exec ends a shell's children at the timeout, and rejects with the reason of an abort", async () => {
    const { value, ms } = await took(exec(["bash", "-c", "sleep 6; true"], { cwd, timeoutMs: 300 }));
    expect(value.timedOut).toBe(true);
    expect(ms).toBeLessThan(3000);
    const abort = new AbortController();
    setTimeout(() => abort.abort(new Error("cancelled by the owner")), 100);
    await expect(run(["bash", "-c", "sleep 6; true"], { cwd, signal: abort.signal })).rejects.toThrow("cancelled by the owner");
  });

  it("autodev's command keeps its messages, with credentials redacted", async () => {
    const signal = new AbortController().signal;
    expect(await command("bash", ["-c", "cat"], { cwd, signal, input: "hello" })).toBe("hello");
    await expect(command("bash", ["-c", "echo https://user:key@host/x >&2; exit 3"], { cwd, signal })).rejects.toThrow("bash failed https://user:key@host/x".replace("https://user:key@", "[redacted]@"));
    await expect(command("bash", ["-c", "sleep 6; true"], { cwd, signal, timeout: 200 })).rejects.toThrow("bash timed out");
  });
});

describe("sessionExists", () => {
  it("is false for a deleted session and on a host without sessions", async () => {
    const controller = { resolveAgent: async (id: string) => (id === "here" ? { agent: {} } : { error: { code: "missing" } }) };
    const get = (name: string) => (name === "sessionController" ? controller : undefined);
    expect(await sessionExists(get, "here")).toBe(true);
    expect(await sessionExists(get, "deleted")).toBe(false);
    expect(await sessionExists(() => undefined, "here")).toBe(false);
  });
});
