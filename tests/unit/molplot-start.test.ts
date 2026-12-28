/** molplot: a start that failed is tried again, charts do not take each other's page, and what goes wrong is said. */
import { afterEach, describe, expect, it } from "@rstest/core";
import { chmodSync, mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { chartPage } from "../../packages/molplot/src/chart.js";
import { apply, type MolplotTool, molplotTools } from "../../packages/molplot/src/index.js";

const env = { ...process.env };
afterEach(() => {
  process.env = { ...env };
});

const chart = { kind: "scatter", title: "Energy", x: [1], y: [2] };
const agent = (id: string) => ({ agent: { session: { id } } });

it("a start that failed is tried again at the next call", async () => {
  const dir = mkdtempSync(join(tmpdir(), "molplot-start-"));
  const python = join(dir, "python");
  const dist = join(dir, "dist");
  // Answers both programs: where the bundle is, and a spec.
  writeFileSync(python, `#!/bin/bash\ncase "$2" in *MOLPLOT_DIST*) echo ${dist};; *) cat >/dev/null; echo '{"mark":"point"}';; esac\n`);
  chmodSync(python, 0o755);
  process.env.MOLPLOT_PYTHON = python;
  process.env.MOLPLOT_PORT = "0";
  const tools: MolplotTool[] = [];
  let stop!: () => void | Promise<void>;
  apply({ tools: { register: (tool) => void tools.push(tool as MolplotTool) }, effect: (execute) => void (stop = execute()) });
  try {
    await expect(tools[0]!.execute(chart)).rejects.toThrow(/elements\.js/);
    mkdirSync(dist);
    writeFileSync(join(dist, "elements.js"), "");
    const { meta } = await tools[0]!.execute(chart);
    expect(await (await fetch(String(meta.url))).text()).toContain('"mark":"point"');
  } finally {
    await stop();
  }
});

describe("a chart's page", () => {
  const server = { url: "", publish: (name: string) => name, close: async () => {} };
  const runner = { spec: async () => ({}) };

  it("is its own: another title or session has another url, the same chart drawn again the same", async () => {
    const [tool] = molplotTools({ runner, server });
    const url = async (title: string, session: string, name?: string) => (await tool!.execute({ ...chart, title, ...(name !== undefined && { name }) }, agent(session))).meta.url;
    const first = await url("Energy (eV)", "s1");
    expect(await url("Energy (eV)", "s1")).toBe(first);
    const all = [first, await url("Energy eV", "s1"), await url("Energy (eV)", "s2"), await url("能量", "s1"), await url("电流", "s1"), await url("a", "s1", "x"), await url("b", "s1", "x")];
    expect(new Set(all).size).toBe(all.length);
  });

  it("holds any text of the spec without ending its element", () => {
    const spec = { title: "</script><script>alert(1)</script>" };
    const html = chartPage("t", spec);
    const json = /<script type="application\/json">\n(.*)\n<\/script>/.exec(html)![1]!;
    expect(json).not.toContain("<");
    expect(JSON.parse(json)).toEqual(spec);
  });

  it("is served though the workspace refused the chart, and the agent is told", async () => {
    const [tool] = molplotTools({ runner, server, keep: () => { throw new Error("index.md is the project's own file"); } });
    const value = await tool!.execute(chart, agent("s"));
    expect(value.text).toContain("could not be kept in the workspace, so a report cannot cite it: index.md is the project's own file");
    expect(value.meta).toMatchObject({ keepError: "index.md is the project's own file" });
    expect(value.meta).not.toHaveProperty("asset");
  });
});
