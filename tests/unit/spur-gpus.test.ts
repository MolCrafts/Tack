/** A new run starts only once a person has said how many GPUs it may use. */
import { describe, expect, it } from "@rstest/core";
import { Molq } from "../../packages/compute/src/molq.ts";
import { apply } from "../../packages/spur/src/index.ts";
import { ASK_GPUS, gpuBudget, withGpus } from "../../packages/spur/src/gpus.ts";

/** The `spur_run` tool as a session has it. */
function tool(providers = ["codex", "rein"]) {
  let run: { execute(args: unknown, exec: unknown): Promise<unknown> } | undefined;
  const services: Record<string, unknown> = { subagents: { list: () => providers } };
  const ctx = {
    on: () => () => undefined,
    get: (name: string) => services[name],
    effect: () => undefined,
    logger: { warn: () => undefined, info: () => undefined },
    workflowEngine: { start: () => { throw new Error("nothing may start"); } },
    tools: { register: (given: typeof run) => { run = given; return () => undefined; } },
  };
  apply(ctx as never, { persist: false });
  return run!;
}

describe("the GPUs of a run", () => {
  it("are asked for before anything starts", async () => {
    const agent = { id: "s", session: { id: "s", header: { cwd: process.cwd() } } };
    await expect(tool().execute({ args: { target: "x" } }, { agent, signal: new AbortController().signal })).rejects.toThrow(ASK_GPUS);
  });

  it("requires Rein even when project review is off, persistence and a classic run for chief changes", async () => {
    const agent = { id: "s", session: { id: "s", header: { cwd: process.cwd() } } };
    const exec = { agent, signal: new AbortController().signal };
    const args = { compute: { enabled: false }, review: false, chief_change: { checkout: process.cwd(), branch: "test", check: "true" } };
    for (const review of [false, true]) {
      await expect(tool(["codex"]).execute({ args: { ...args, review } }, exec)).rejects.toThrow(/chief_change requires Rein.*or omit chief_change$/);
    }
    await expect(tool(["codex"]).execute({ args: { compute: args.compute } }, exec)).rejects.toThrow("args.review false");
    await expect(tool().execute({ args }, exec)).rejects.toThrow("persistent journals");
    await expect(tool().execute({ args: { ...args, pipeline: ["dev"] } }, exec)).rejects.toThrow("classic");
  });

  it("are a whole number, and not needed where no compute is used", () => {
    expect([gpuBudget(undefined), gpuBudget({ compute: { enabled: false } }), gpuBudget({ pipeline: ["opt"] }), gpuBudget({ compute: { gpu_budget: 0 } })]).toEqual(["unasked", "not needed", "not needed", 0]);
    expect(() => gpuBudget({ compute: { gpu_budget: "four" } })).toThrow(/whole number/);
    expect(withGpus({ goal: "g", compute: { cpus: 8 } }, 4)).toEqual({ goal: "g", compute: { cpus: 8, gpu_budget: 4 } });
  });

  it("are written to molq, which counts the jobs too", async () => {
    const asked: string[] = [];
    const molq = new Molq(() => ({}) as never, async (_config, args) => {
      asked.push(args.join(" "));
      return { ok: true, result: { snapshots: [{}, {}] } };
    });
    await molq.setGpuBudget(4);
    expect(await molq.jobs("gpu-1", "queued")).toBe(2);
    expect(asked).toEqual(['rpc config.set --params {"key":"gpu_budget","value":4}', "job list gpu-1 --state queued"]);
  });
});
