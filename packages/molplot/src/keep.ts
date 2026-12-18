/**
 * A chart kept in the session's workspace, in molab's format (`@tack/lab`):
 * the page and its Vega-Lite spec become one asset of the `molplot` project,
 * so molab's workbench lists it and a report can cite `molab:asset/<id>`.
 * The workspace follows the session (`sessionWorkspaceRoot` in `@tack/lab`).
 */
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openWorkspace, type AssetRecord } from "@tack/lab";

export interface KeptChart {
  name: string;
  title: string;
  kind: string;
  spec: unknown;
  html: string;
}

/** Register the chart under `<root>/projects/molplot/assets/<title>`; the same title replaces it. */
export function keepChart(root: string, chart: KeptChart): AssetRecord {
  const dir = mkdtempSync(join(tmpdir(), "molplot-chart-"));
  try {
    writeFileSync(join(dir, "chart.html"), chart.html);
    writeFileSync(join(dir, "spec.vl.json"), `${JSON.stringify(chart.spec, null, 2)}\n`);
    return openWorkspace(root)
      .project("molplot", { description: "Charts made with MolPlot" })
      .importAsset({ title: chart.title || chart.name, source: dir, uri: `molplot_chart:${chart.name}`, createdBy: { id: "tack-molplot", type: "software", name: "Tack molplot" }, mediaType: "text/html", tags: { kind: chart.kind } });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
