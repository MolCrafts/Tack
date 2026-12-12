/**
 * The two molab reads that follow an execution: the run (which reconciles a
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
    const response = await this.fetcher(`${url.replace(/\/$/u, "")}${path}`, { headers: { accept: "application/json", ...(token !== undefined && { authorization: `Bearer ${token}` }) } });
    const text = await response.text();
    if (!response.ok) throw new Error(`molab ${response.status} on GET ${path.split("?")[0]}: ${text.slice(0, 300)}`);
    return text === "" ? null : JSON.parse(text);
  }

  /** The execution as molab has it now (the run read first, so a remote job is reconciled). */
  async execution(at: Locator, id: string): Promise<ExecutionView> {
    await this.get(runPath(at));
    const value = (await this.get(`${runPath(at)}/executions/${seg(id)}`)) as ExecutionView;
    if (typeof value?.status !== "string") throw new Error(`molab returned no status for execution ${id}`);
    return value;
  }
}
