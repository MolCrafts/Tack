/**
 * Molab project documents and the reads that follow an execution: the run (which reconciles a
 * remote molq job on molab's side) and the execution itself. Research's own
 * client is not exported, so this asks molab directly with the same
 * settings (`molab.url`, the token from `molab.tokenEnv`).
 */
export interface MolabSettings {
  url: string;
  token?: string;
}

export interface ExecutionView {
  id: string;
  status: string;
  startedAt?: string | null;
  finishedAt?: string | null;
  error?: unknown;
  executor?: { backend?: string; target?: string; request_key?: string } & Record<string, unknown>;
}

export interface Locator {
  project: string;
  experiment: string;
  run: string;
}

const seg = encodeURIComponent;
const runPath = (at: Locator) => `/api/projects/${seg(at.project)}/experiments/${seg(at.experiment)}/runs/${seg(at.run)}`;

/** molab's terminal execution states. */
export const TERMINAL = new Set(["succeeded", "failed", "cancelled", "interrupted"]);

export class MolabReader {
  constructor(
    private readonly settings: () => MolabSettings,
    private readonly fetcher: typeof fetch = fetch,
  ) {}

  private async get(path: string): Promise<unknown> {
    const { url, token } = this.settings();
    const response = await this.fetcher(`${url.replace(/\/$/u, "")}${path}`, { signal: AbortSignal.timeout(20000), headers: { accept: "application/json", ...(token !== undefined && { authorization: `Bearer ${token}` }) } });
    const text = await response.text();
    if (!response.ok) throw new Error(`molab ${response.status} on GET ${path.split("?")[0]}: ${text.slice(0, 300)}`);
    return text === "" ? null : JSON.parse(text);
  }

  /** Project documents can predate the session ledger. */
  async graph() {
    const { nodes, edges } = await this.get("/api/knowledge/graph") as { nodes: Record<string, unknown>[]; edges: Record<string, string>[] };
    return {
      notes: nodes.map(({ relPath, title, name, cls, status, updatedAt, hostPath, tags, format }) => ({ relPath, title, name, cls, status, updatedAt, hostPath, tags, format })),
      edges: edges.map(({ source, target, role, kind }) => ({ source, target, role, kind })),
    };
  }

  async workspace() {
    const { runs } = await this.get("/api/workspace/runs") as { runs: Array<{
      id: string; name: string; projectName: string; projectId: string; experimentName: string; experimentId: string;
      executions: Array<{ executionId: string; status: string; startedAt: string; errorMessage?: string; backend?: string; schedulerJobId?: string }>;
    }> };
    return runs.flatMap((run) => run.executions.map(({ executionId, status, startedAt, errorMessage, backend, schedulerJobId }) => ({
      project: run.projectId, projectName: run.projectName, experiment: run.experimentId, experimentName: run.experimentName,
      run: run.id, runName: run.name, execution: executionId, status, startedAt, errorMessage, backend, schedulerJobId,
    })));
  }

  async workflow(at: Locator, id: string) {
    return this.get(`${runPath(at)}/executions/${seg(id)}/workflow`);
  }

  /** Keep log reads within the resolved execution and omit foreign assets. */
  async detail(at: Locator, id: string, stream: "run" | "stdout" | "stderr" | "assets", offset: number) {
    const base = `${runPath(at)}/executions/${seg(id)}`;
    if (stream !== "assets") return this.get(`${base}/logs/${stream}?offset=${offset}`);
    const output = await this.get(`${base}/outputs`) as { assets: Record<string, unknown>[] };
    return { assets: output.assets.filter((a) => a.projectId === at.project && a.runId === at.run && a.executionId === id)
      .map(({ title, task, ref, size, mediaType }) => ({ title, task, ref, size, mediaType })) };
  }

  async notes() {
    const data = await this.get("/api/knowledge") as { notes: Record<string, unknown>[] };
    return data.notes.map(({ relPath, title, name, cls, status, updatedAt }) => ({ relPath, title, name, cls, status, updatedAt }));
  }

  async note(path: string) {
    const note = await this.get("/api/knowledge/note?" + new URLSearchParams({ path }).toString()) as Record<string, unknown>;
    if (note.relPath !== path || typeof note.body !== "string") throw new Error("Missing research document");
    return { body: note.body, fields: note.fields, cls: note.cls, name: note.name, links: note.links, cards: note.cards };
  }

  /** The execution as molab has it now (the run read first, so a remote job is reconciled). */
  async execution(at: Locator, id: string): Promise<ExecutionView> {
    await this.get(runPath(at));
    const value = (await this.get(`${runPath(at)}/executions/${seg(id)}`)) as ExecutionView;
    if (typeof value?.status !== "string") throw new Error(`molab returned no status for execution ${id}`);
    return value;
  }
}
