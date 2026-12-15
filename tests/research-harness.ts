/**
 * The research tools wired the way `apply` wires them, over an in-memory
 * molab: each tool is the DSH tool `toDshTool` builds, called with a DSH-like
 * execution (call id, signal).
 */
import { parseConfig } from "../packages/research/src/config.js";
import { toDshTool } from "../packages/research/src/dsh/adapter.js";
import { researchTools } from "../packages/research/src/index.js";
import { MolabClient } from "../packages/research/src/molab/client.js";
import type { ResearchDeps, ToolValue } from "../packages/research/src/tools/types.js";
import { type FakeMolab, startFakeMolab } from "./fake-molab.js";

export interface ResearchHarness {
  molab: FakeMolab;
  deps: ResearchDeps;
  /** Call a research tool as DSH would, from session S1. */
  call(name: string, args: Record<string, unknown>): Promise<ToolValue>;
  close(): Promise<void>;
}

type DshTool = { name: string; execute(args: unknown, exec: unknown): Promise<ToolValue> };

export async function researchHarness(): Promise<ResearchHarness> {
  const molab = await startFakeMolab();
  const deps: ResearchDeps = { config: parseConfig({}), molab: new MolabClient({ url: molab.url }) };
  let calls = 0;
  const call: ResearchHarness["call"] = async (name, args) => {
    const tool = researchTools(deps)
      .map((spec) => toDshTool(spec) as DshTool)
      .find((candidate) => candidate.name === name);
    if (tool === undefined) throw new Error(`no tool ${name}`);
    const exec = { signal: new AbortController().signal, callId: `call-${++calls}`, agent: { session: { id: "S1" } } };
    return tool.execute(args, exec);
  };
  return { molab, deps, call, close: () => molab.close() };
}
