/** Read-only panel projections. Resolve records by identity, never by an ID supplied as a path. */
import { readdir, readFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { splitRelations } from "./relations.js";
import { parseDoc } from "./files.js";
import { slugify } from "./protocol.js";
import { entityDir } from "./workspace.js";

async function entries(dir: string, files = false) {
  const children = await readdir(dir, { withFileTypes: true }).catch(() => []);
  return children.filter((entry) => files ? entry.isFile() : entry.isDirectory()).map((entry) => entry.name);
}

async function document(path: string) {
  try {
    return parseDoc(await readFile(path, "utf8"));
  } catch {
    return undefined;
  }
}

async function runAssets(experiment: string, runId: string) {
  const dir = join(experiment, "assets");
  const assets = [];
  for (const slot of await entries(dir)) {
    try {
      const { id, title, origin } = JSON.parse(await readFile(join(dir, slot, "asset.json"), "utf8")) as {
        id: string; title: string; origin?: { run_id?: string; execution_id?: string; task?: string };
      };
      if (origin?.run_id === runId) assets.push({ id, title, execution: origin.execution_id, task: origin.task });
    } catch {
      // A single unreadable asset must not hide the journal.
    }
  }
  return assets;
}

interface Task {
  task_id: string;
  task_type?: string;
  config?: { phase?: string };
  status: string;
  error?: unknown;
  reason?: string;
}

export async function readRunView(root: string, project: string, experiment: string, match: {
  workflowRun?: string;
  parameters?: Record<string, string | number>;
  execution?: string;
}) {
  const base = join(root, "projects", slugify(project), "experiments");
  if (!match.workflowRun && !match.parameters) return undefined;
  // One directory by its name. Earlier versions gave a name without Latin letters several, at random.
  const named = [];
  if (slugify(experiment) === "") {
    for (const entry of await entries(base)) if ((await document(join(base, entry, "index.md")))?.record.name === experiment) named.push(entry);
  } else named.push(basename(entityDir(base, experiment)));
  for (const name of named) {
    const experimentDir = join(base, name);
    const runs = join(experimentDir, "runs");
    for (const run of await entries(runs)) {
      const dir = join(runs, run);
      if (match.parameters) {
        const values = (await document(join(dir, "index.md")))?.record.parameters as Record<string, unknown> | undefined;
        if (!Object.entries(match.parameters).every(([key, value]) => values?.[key] === value)) continue;
      }
      const executions = (await entries(join(dir, "executions"))).filter((id) => /^e\d+$/.test(id)).sort((a, b) => Number(b.slice(1)) - Number(a.slice(1)));
      for (const id of executions) {
        if (match.execution && id !== match.execution) continue;
        const path = join(dir, "executions", id);
        try {
          const record = JSON.parse(await readFile(join(path, "execution.json"), "utf8")) as { run_id: string; executor: { plugin: string; workflow_run?: string }; status: string };
          if (record.executor.plugin !== `@tack/${project}` || (match.workflowRun && record.executor.workflow_run !== match.workflowRun)) continue;
          const journal = JSON.parse(await readFile(join(path, "workflow.json"), "utf8")) as { task_configs: Task[]; links: unknown[]; loops?: unknown[]; parallels?: unknown[] };
          if (!Array.isArray(journal.task_configs)) continue;
          const docs = [];
          const notes = join(dir, "knowledges");
          for (const file of await entries(notes, true)) {
            if (!file.endsWith(".md")) continue;
            const doc = await document(join(notes, file));
            if (!doc) continue;
            const { narrative, links } = splitRelations(doc.body);
            docs.push({ file, cls: doc.record.class, links, body: narrative.slice(0, 65536) });
          }
          const assets = project === "taskforge" ? await runAssets(experimentDir, record.run_id) : [];
          return {
            workspace: basename(root), experiment: name, run, execution: id, status: record.status,
            task_configs: journal.task_configs, links: journal.links, loops: journal.loops, parallels: journal.parallels, docs, assets,
          };
        } catch {
          // A missing or incomplete attempt cannot stand in for this one.
          if (match.parameters) return undefined;
        }
      }
    }
  }
  return undefined;
}
