import { describe, expect, it } from "@rstest/core";
import { chartPage } from "../../packages/molplot/src/chart.js";
import { apply, molplotTools } from "../../packages/molplot/src/index.js";
import { keepChart } from "../../packages/molplot/src/keep.js";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

describe("molplot", () => {
  it("puts MolPlot's element around the spec and loads MolPlot's bundle", () => {
    const html = chartPage("Energy", { mark: "bar", data: { values: [{ cat: "a", val: 1 }] } });
    expect(html).toContain("<molplot-chart");
    expect(html).toContain('<script type="module" src="/vendor/elements.js">');
    expect(html).toContain('"mark":"bar"');
    expect(html).not.toContain("vega.embed");
  });

  it("asks for a read-only preview and leaves the element's layout to MolPlot", () => {
    const html = chartPage("Energy", { mark: "bar" });
    expect(html).toContain('<molplot-chart mode="readonly" label="Energy"');
    expect(chartPage('a "b" <c>', {})).toContain('label="a &quot;b&quot; &lt;c&gt;"');
    // A page rule on the element overrode MolPlot's layout and the chart grew.
    expect(html).not.toMatch(/molplot-chart\s*\{/);
    // No favicon request to a server that has none.
    expect(html).toContain('<link rel="icon" href="data:,">');
  });

  it("publishes the page MolPlot specified and refuses a series of the wrong length", async () => {
    const pages = new Map<string, string>();
    const [chart, workbench] = molplotTools(
      {
        runner: { spec: async (request) => ({ mark: request.kind, title: request.title }) },
        server: {
          url: "http://127.0.0.1:8771",
          publish: (name, html) => {
            pages.set(name, html);
            return `http://127.0.0.1:8771/${name}`;
          },
          close: async () => {},
        },
      },
      async (script, port) => `http://127.0.0.1:${port}/?script=${script}`,
    );
    const value = await chart!.execute({
      kind: "bar",
      title: "Chain energy",
      name: "chain-energy",
      categories: ["before", "after"],
      series: [{ id: "e", values: [28.91, 15.19] }],
      yLabel: "eV",
    });
    expect(value.meta.url).toBe("http://127.0.0.1:8771/chain-energy.html");
    expect(pages.get("chain-energy.html")).toContain("<molplot-chart");
    await expect(chart!.execute({ kind: "bar", title: "Bad", categories: ["a"], series: [{ id: "e", values: [1, 2] }] })).rejects.toThrow(/values/);
    const bench = await workbench!.execute({ script: "figures.py" });
    expect(bench.meta.url).toBe("http://127.0.0.1:8772/?script=figures.py");
  });

  it("leaves no tool registered when a later registration is refused", () => {
    let calls = 0;
    let disposed = false;
    const register = () => {
      if (++calls === 2) throw new Error("registry refused");
      return () => void (disposed = true);
    };
    expect(() => apply({ tools: { register } })).toThrow("registry refused");
    expect(disposed).toBe(true);
  });

  it("keeps the chart as an asset of the session's workspace", async () => {
    const root = mkdtempSync(join(tmpdir(), "molplot-ws-"));
    const [chart] = molplotTools({
      runner: { spec: async (request) => ({ mark: request.kind, title: request.title }) },
      server: { url: "", publish: (name) => `http://127.0.0.1:8771/${name}`, close: async () => {} },
      keep: (kept) => keepChart(root, kept).ref,
    });
    const value = await chart!.execute({ kind: "scatter", title: "Energy vs step", x: [1, 2], y: [3, 4] });
    expect(String(value.meta.asset)).toMatch(/^molab:asset\/[0-9a-f-]{36}$/);
    expect(value.text).toContain(String(value.meta.asset));
    const slot = join(root, "projects", "molplot", "assets", "energy-vs-step");
    expect(JSON.parse(readFileSync(join(slot, "asset.json"), "utf8"))).toMatchObject({ title: "Energy vs step", file: "payload", media_type: "text/html", origin: { kind: "import", uri: "molplot_chart:energy-vs-step" }, tags: { kind: "scatter" } });
    expect(JSON.parse(readFileSync(join(slot, "payload", "spec.vl.json"), "utf8"))).toEqual({ mark: "scatter", title: "Energy vs step" });
    expect(readFileSync(join(slot, "payload", "chart.html"), "utf8")).toContain("<molplot-chart");
    // Without a workspace the chart is only served.
    const [plain] = molplotTools({ runner: { spec: async () => ({}) }, server: { url: "", publish: (name) => name, close: async () => {} }, keep: () => undefined });
    expect((await plain!.execute({ kind: "scatter", title: "t", x: [1], y: [2] })).meta.asset).toBeUndefined();
  });
});
