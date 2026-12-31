import { readFile } from "node:fs/promises";
/**
 * An in-memory stand-in for `molab serve`, covering the endpoints the research
 * tools call, with molab's wire shapes (camelCase JSON, workspace-relative
 * paths, `molab:` refs): the workspace context, knowledge search, structure
 * and attempt verbs, outputs and logs, and knowledge documents.
 */
import { withRelations, type Relation } from "../packages/lab/src/relations.ts";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";

/** molab's states of an attempt (`workspace/domain.py`, `ExecutionStatus`). */
export type FakeStatus = "queued" | "running" | "finalizing" | "succeeded" | "failed" | "cancelled" | "interrupted" | "stopped";

export interface FakeExecution {
  id: string;
  runId: string;
  mode: string;
  status: FakeStatus;
  createdAt: string;
  log?: string;
  finishedAt?: string | null;
  executor: Record<string, unknown>;
  environment: Record<string, unknown>;
  error?: Record<string, unknown> | null;
}

export interface FakeDoc {
  cls: string;
  name: string;
  hostPath: string;
  createdBy: string;
  body: string;
  sources: string[];
  edges: Pick<Relation, "target" | "role">[];
  fields: Record<string, unknown>;
}

export interface FakeMolab {
  url: string;
  readonly docs: Map<string, FakeDoc>;
  readonly executions: Map<string, FakeExecution[]>;
  readonly requests: string[];
  /** Documents a create rewrote in place (the same name again), in order. */
  readonly rewrites: string[];
  /** Documents deleted, in order. */
  readonly deleted: string[];
  /** Create an experiment and a run under the served project; returns their ids. */
  seedRun(params?: Record<string, unknown>): { experiment: string; run: string };
  link(path: string, target: string, role: Relation["role"]): void;
  settle(run: string, execution: string, status: FakeStatus): void;
  /** Put an ordinary workspace file in place (a worker's product). */
  plantFile(relPath: string): void;
  /** What `GET /api/projects/{p}/experiments/{id}/workflow/dry-run` answers for an experiment (until set: 404, no workflow stored). */
  dryRun(experiment: string, answer: { status?: number; body: unknown }): void;
  /** What `GET .../executions/{id}/outputs` answers for an attempt (default: results only). */
  outputs(execution: string, body: Record<string, unknown>): void;
  close(): Promise<void>;
}

function declaredState(doc: FakeDoc) {
  const { status, verdict, items } = doc.fields;
  return { status: doc.cls === "Note" ? String(status ?? "active") : status, verdict, items };
}

const PROJECT = "P1";
/** As molab's content rule: a Report or Finding rests on an asset, run or execution. */
const EVIDENCED = ["Report", "Finding"];
const ANCHOR = /^molab:(asset\/|experiment\/[^/]+\/run\/)/;
const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

async function readBody(req: IncomingMessage): Promise<unknown> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  const text = Buffer.concat(chunks).toString("utf8");
  return text === "" ? undefined : JSON.parse(text);
}

export async function startFakeMolab(root = "/tmp/fake-ws/projects/polymer"): Promise<FakeMolab> {
  const experiments = new Map<string, { id: string; projectId: string; name: string; path: string; ref: string; parameterSpace: Record<string, unknown> }>();
  const runs = new Map<string, { id: string; name: string; path: string; projectId: string; experimentId: string; parameters: Record<string, unknown>; inputs: string[] }>();
  const executions = new Map<string, FakeExecution[]>();
  const docs = new Map<string, FakeDoc>();
  const requests: string[] = [];
  const rewrites: string[] = [];
  const deleted: string[] = [];
  const files = new Set<string>();
  const dryRuns = new Map<string, { status?: number; body: unknown }>();
  const outputs = new Map<string, Record<string, unknown>>();
  let counter = 0;

  const addExperiment = (name: string) => {
    const id = `E${++counter}`;
    const experiment = { id, projectId: PROJECT, name, path: `experiments/${slug(name)}`, ref: `molab:experiment/${id}`, parameterSpace: {} };
    experiments.set(id, experiment);
    return experiment;
  };
  const addRun = (experimentId: string, parameters: Record<string, unknown>, inputs: string[] = []) => {
    const experiment = experiments.get(experimentId)!;
    const id = `R${++counter}`;
    const name = Object.entries(parameters).map(([k, v]) => `${k}=${String(v)}`).join("_") || id;
    const run = { id, name, path: `${experiment.path}/runs/${name}`, projectId: PROJECT, experimentId, parameters, inputs };
    runs.set(id, run);
    executions.set(id, []);
    return run;
  };
  const runRef = (run: { id: string; experimentId: string; projectId: string }) => {
    const attempts = executions.get(run.id) ?? [];
    const last = attempts.at(-1);
    return { runId: run.id, experimentId: run.experimentId, projectId: run.projectId, status: last?.status ?? "created", currentExecutionId: last?.id ?? null };
  };
  /** molab's WorkspaceContext read-model, camel-cased as its route serves it. */
  const context = () => {
    const all = [...runs.values()].map(runRef);
    return {
      workspace: { id: "W1", name: "fake", root, targets: ["local"] },
      focus: { projectId: null, experimentId: null, runId: null, selectedObjectRefs: [] },
      projects: [{ id: PROJECT, name: "Polymer" }],
      experiments: [...experiments.values()].map(({ id, name, projectId, parameterSpace }) => ({ id, name, projectId, parameterSpace })),
      workflows: [],
      recentRuns: all,
      failedRuns: all.filter((run) => run.status === "failed"),
      runningRuns: all.filter((run) => run.status === "queued" || run.status === "running"),
      assets: [],
      knowledge: [...docs.entries()].map(([path, doc]) => ({ path, cls: doc.cls, title: doc.name })),
      staleOrMissing: [],
    };
  };

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const url = new URL(req.url ?? "/", "http://fake");
    const method = req.method ?? "GET";
    const body = (await readBody(req)) as Record<string, unknown> | undefined;
    requests.push(`${method} ${url.pathname}`);
    const send = (status: number, value: unknown) => {
      res.writeHead(status, { "content-type": "application/json" });
      res.end(JSON.stringify(value));
    };
    const fail = (status: number, detail: string) => send(status, { detail });
    const path = url.pathname;
    if (path === "/mounted.html") {
      res.writeHead(200, { "content-type": "text/html" });
      res.end(await readFile(new URL("./fixtures/molab-mounted.html", import.meta.url)));
      return;
    }
    let m: RegExpMatchArray | null;
    // Like molab, an experiment segment may be its id, its name or its slug.
    const experimentId = (key: string): string => (experiments.has(key) ? key : ([...experiments.values()].find((e) => e.name === key || slug(e.name) === key)?.id ?? key));

    if (method === "GET" && path === "/api/knowledge/graph") {
      return send(200, {
        nodes: [...docs].map(([relPath, doc]) => ({ relPath, cls: doc.cls, name: doc.name,
          title: doc.fields.title, ...declaredState(doc), updatedAt: doc.fields.updatedAt })),
        edges: [...docs].flatMap(([source, doc]) => doc.edges.map(({ target, role }) =>
          ({ source, target, role, kind: target.startsWith("molab:") ? "ref" : "document" }))),
      });
    }
    if (method === "GET" && path === "/api/workspace/runs") {
      return send(200, { runs: [...runs.values()].map(run => ({
        ...run, projectName: context().projects[0]?.name, experimentName: experiments.get(run.experimentId)?.name,
        executions: (executions.get(run.id) ?? []).map(a => ({ executionId: a.id, status: a.status, startedAt: a.createdAt,
          backend: a.executor.backend, errorMessage: a.error?.message })),
      })) });
    }
    if (method === "GET" && path === "/api/workspace/scope") return send(200, { id: context().projects[0]?.id, name: context().projects[0]?.name });
    if (method === "GET" && path === "/api/workspace/context") return send(200, context());

    if ((m = path.match(/^\/api\/projects\/([^/]+)\/experiments\/([^/]+)\/workflow\/dry-run$/)) && method === "GET") {
      if (!experiments.has(experimentId(m[2]!))) return fail(404, "experiment not found");
      const answer = dryRuns.get(experimentId(m[2]!));
      if (answer === undefined) return fail(404, "no workflow.ir.json is stored for this experiment");
      return send(answer.status ?? 200, answer.body);
    }
    if ((m = path.match(/^\/api\/projects\/([^/]+)\/experiments$/)) && method === "POST") {
      return send(201, addExperiment(String(body?.name)));
    }
    if ((m = path.match(/^\/api\/projects\/([^/]+)\/experiments\/([^/]+)\/runs$/)) && method === "POST") {
      if (!experiments.has(experimentId(m[2]!))) return fail(404, "experiment not found");
      return send(201, addRun(experimentId(m[2]!), (body?.params as Record<string, unknown>) ?? {}, (body?.inputs as string[]) ?? []));
    }
    if ((m = path.match(/^\/api\/projects\/([^/]+)\/experiments\/([^/]+)\/runs\/([^/]+)(\/.*)?$/))) {
      const run = runs.get(m[3]!);
      if (run === undefined) return fail(404, "run not found");
      const rest = m[4] ?? "";
      const attempts = executions.get(run.id)!;
      if (rest === "" && method === "GET") return send(200, run);
      if (rest === "/executions" && method === "POST") {
        if (body?.requestKey) {
          const existing = attempts.find((item) => item.executor.request_key === body.requestKey);
          if (existing) return send(201, existing);
        }
        const attempt: FakeExecution = {
          id: `e${String(attempts.length + 1).padStart(2, "0")}`,
          runId: run.id,
          mode: String(body?.mode ?? "initial"),
          status: "queued",
          createdAt: new Date().toISOString(),
          executor: { backend: "molq", request_key: body?.requestKey, target: body?.target ?? "local", requested_by: body?.requestedBy ?? null },
          environment: {},
        };
        attempts.push(attempt);
        return send(201, attempt);
      }
      if ((m = rest.match(/^\/executions\/([^/]+)(\/.*)?$/))) {
        const attempt = attempts.find((item) => item.id === m![1]);
        if (attempt === undefined) return fail(404, "execution not found");
        const tail = m[2] ?? "";
        if (tail === "" && method === "GET") return send(200, attempt);
        if (tail === "/cancel" && method === "POST") {
          attempt.status = "cancelled";
          return send(200, attempt);
        }
        if (tail === "/outputs" && method === "GET") {
          return send(200, { executionId: attempt.id, stdout: null, stderr: null, runtime: null, assets: [], evidence: [], unregistered: [], results: {}, ...outputs.get(attempt.id) });
        }
        if (tail.startsWith("/logs/")) {
          const log = Buffer.from(attempt.log ?? "step 100 ok\n");
          return send(200, { text: log.subarray(Number(url.searchParams.get("offset"))).toString(), nextOffset: log.length, eof: true, size: log.length });
        }
      }
      return fail(404, `no route ${method} ${path}`);
    }

    if (method === "GET" && path === "/api/targets") {
      return send(200, { targets: [{ name: "local", isRemote: false }, { name: "cluster", isRemote: true, clusterId: "gpu" }], total: 2 });
    }
    if (method === "GET" && path === "/api/knowledge/search") {
      const q = (url.searchParams.get("q") ?? "").toLowerCase();
      const hits = [...docs.entries()]
        .filter(([, doc]) => doc.body.toLowerCase().includes(q) || doc.name.toLowerCase().includes(q))
        .map(([relPath, doc]) => ({ path: relPath, title: doc.name, cls: doc.cls, tags: [], snippet: doc.body.slice(0, 80), source: "workspace" }));
      return send(200, { hits, truncated: false });
    }
    if (method === "GET" && path === "/api/knowledge") {
      // List and graph expose the declared document state.
      const status = url.searchParams.get("status");
      const notes = [...docs.entries()]
        .map(([relPath, doc]) => ({
          name: doc.name,
          title: doc.name,
          relPath,
          hostPath: doc.hostPath,
          excerpt: doc.body.slice(0, 320),
          tags: [],
          ...declaredState(doc),
          cls: doc.cls,
        }))
        .filter((row) => status === null || row.status === status)
        .sort((a, b) => a.name.localeCompare(b.name));
      return send(200, { notes, references: [], total: notes.length });
    }
    if (method === "GET" && path === "/api/knowledge/note") {
      const relPath = url.searchParams.get("path") ?? "";
      const doc = docs.get(relPath);
      if (doc === undefined) return fail(404, `note ${JSON.stringify(relPath)} not found`);
      const relations = doc.edges.map(({ target, role }, id) => ({
        id, target, role, label: target.split("/").at(-1)!,
        kind: target.startsWith("molab:") ? "ref" : "document",
      }));
      return send(200, { name: doc.name, relPath, cls: doc.cls, body: withRelations(doc.body, relations), narrative: doc.body, relations, links: [], cards: [], fields: doc.fields, format: doc.cls === "Manuscript" ? "tex" : "md" });
    }
    if (method === "POST" && path === "/api/knowledge/doc") {
      const name = String(body?.name);
      const hostPath = String(body?.hostPath ?? "");
      const cls = String(body?.cls ?? "Note");
      const relPath = `${hostPath === "" ? "" : `${hostPath}/`}knowledges/${slug(name)}.${cls === "Manuscript" ? "tex" : "md"}`;
      const sources = (body?.sources as string[] | undefined) ?? [];
      const cites = ((body?.cites as { target: string; role?: Relation["role"] }[] | undefined) ?? []).map((cite) => ({ target: cite.target, role: cite.role ?? "cites" as const }));
      const fields = (body?.fields as Record<string, unknown> | undefined) ?? {};
      const createdBy = body?.createdBy;
      const resolves = (item: string) => item.startsWith("molab:") || /^(https?:\/\/|doi:|10\.)/i.test(item) || files.has(item);
      const missing = sources.find((item) => !resolves(item));
      if (missing !== undefined) return fail(422, `source ${missing} names nothing in this workspace`);
      const dangling = cites.find((cite) => !cite.target.startsWith("molab:") && !docs.has(cite.target));
      if (dangling !== undefined) return fail(422, `cite target ${dangling.target} names nothing`);
      if (EVIDENCED.includes(cls) && ![...sources, ...cites.map((cite) => cite.target)].some((item) => ANCHOR.test(item))) {
        return fail(422, `knowledge.unanchored: a ${cls} links no molab: asset, run or execution`);
      }
      const prior = docs.get(relPath);
      const summary = { name, title: name, relPath, hostPath, excerpt: "", cls };
      if (prior !== undefined) {
        // As molab's write_knowledge: the same name rewrites the document in place (a non-empty body replaced).
        if (prior.cls !== cls) return fail(422, `${relPath} is a ${prior.cls}, not a ${cls}`);
        rewrites.push(relPath);
        const text = String(body?.body ?? "");
        docs.set(relPath, { ...prior, body: text === "" ? prior.body : text, sources: sources.length > 0 ? sources : prior.sources, edges: [...prior.edges, ...cites], fields: { ...prior.fields, ...fields } });
        return send(201, summary);
      }
      docs.set(relPath, { cls, name, hostPath, createdBy: String(createdBy ?? "ui"), body: String(body?.body ?? ""), sources, edges: cites, fields });
      return send(201, summary);
    }
    if (method === "DELETE" && path === "/api/knowledge/doc") {
      const relPath = url.searchParams.get("path") ?? "";
      if (!docs.delete(relPath)) return fail(404, "note not found");
      deleted.push(relPath);
      return send(200, { message: `note '${relPath}' deleted` });
    }
    return fail(404, `no route ${method} ${path}`);
  };

  const server: Server = createServer((req, res) => {
    handle(req, res).catch((error: unknown) => {
      res.writeHead(500, { "content-type": "application/json" });
      res.end(JSON.stringify({ detail: String(error) }));
    });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;

  return {
    url: `http://127.0.0.1:${port}`,
    docs,
    executions,
    requests,
    rewrites,
    deleted,
    seedRun(params = { seq: "ABAB", seed: 1 }) {
      const experiment = addExperiment(`Screen ${counter + 1}`);
      const run = addRun(experiment.id, params);
      return { experiment: experiment.id, run: run.id };
    },
    link(path, target, role) {
      const doc = docs.get(path);
      if (!doc) throw new Error("Unknown document " + path);
      doc.edges.push({ target, role });
    },
    settle(run, execution, status) {
      const attempt = executions.get(run)?.find((item) => item.id === execution);
      if (attempt === undefined) throw new Error(`no attempt ${execution} on ${run}`);
      attempt.status = status;
      attempt.finishedAt = new Date().toISOString();
    },
    plantFile(relPath) {
      files.add(relPath);
    },
    dryRun(experiment, answer) {
      dryRuns.set(experiment, answer);
    },
    outputs(execution, value) {
      outputs.set(execution, value);
    },
    close: () => new Promise<void>((done) => server.close(() => done())),
  };
}
