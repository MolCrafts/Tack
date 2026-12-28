// Pure Research read model powering Graph, Index, Document Reader, and TriageRail.
import { TERMINAL } from "../src/session/statuses.ts";
import { citations } from "../../../scripts/plugin-viewers/graph.ts";
import { runState } from "../../../scripts/plugin-viewers/state.ts";
import { runOfRef } from "./reference.ts";

const RELATION_LABELS: Record<string, string> = {
  derived_from: "Derived from",
  supports: "Supports",
  contradicts: "Contradicts",
  cites: "Cites",
  references: "",
};
const relationLabel = (role: string) => RELATION_LABELS[role] ?? "";

export interface NoteRecord {
  relPath: string;
  name: string;
  title?: string;
  cls?: string;
  status?: string;
  verdict?: string;
  items?: { open?: number; done?: number; blocked?: number };
  updatedAt?: string;
}

export interface EdgeRecord {
  source: string;
  target: string;
  kind: "document" | "ref";
  role: string;
}

export interface ExecutionRecord {
  id: string;
  run: string;
  runName?: string;
  project?: string;
  experiment?: string;
  experimentName?: string;
  status: string;
  startedAt?: string;
  executor?: { backend?: string };
}

export interface RawResearchNode {
  id: string;
  kind: "doc" | "run";
  name: string;
  cls?: string;
  status?: string;
  verdict?: string;
  items?: { open?: number; done?: number; blocked?: number };
  detail?: string;
  note?: NoteRecord;
  latest?: ExecutionRecord;
  attempts?: ExecutionRecord[];
  mine?: boolean;
}

export type ResearchNode = RawResearchNode & {
  order: number;
  rank: number | undefined;
  progress: ReturnType<typeof runState>;
};

export interface RelatedEdge<TNode = ResearchNode> {
  node: TNode;
  role: string;
  link: { from: string; to: string };
}

export function age(at?: string, now = Date.now()): string {
  const ms = now - Date.parse(at ?? "");
  if (!Number.isFinite(ms)) return "";
  const m = Math.round(ms / 60000);
  return m < 1 ? "now" : m < 60 ? `${m}m` : m < 1440 ? `${Math.round(m / 60)}h` : `${Math.round(m / 1440)}d`;
}

/**
 * The canvas graph: every document, every run a document cites, and every
 * run the session started or that is still going. A run node is the run's
 * latest attempt; its other attempts open inside it.
 */
export function buildGraph(
  notes: readonly NoteRecord[],
  edges: readonly EdgeRecord[],
  executions: readonly ExecutionRecord[],
  mine: ReadonlySet<string>,
  showRuns: boolean,
) {
  const byRun = new Map<string, ExecutionRecord[]>();
  for (const row of executions) byRun.set(row.run, [...(byRun.get(row.run) ?? []), row]);
  const runId = (run: string) => `run:${run}`;
  const docs = new Set(notes.map((n) => n.relPath));
  const links: { from: string; to: string; role: string }[] = [];
  const cited = new Set<string>();

  for (const e of edges) {
    if (!docs.has(e.source)) continue;
    if (e.kind === "document" && docs.has(e.target)) {
      links.push({ from: e.source, to: e.target, role: relationLabel(e.role) });
    }
    const run = e.kind === "ref" ? runOfRef(e.target) : undefined;
    if (run !== undefined && byRun.has(run)) {
      cited.add(run);
      links.push({ from: e.source, to: runId(run), role: relationLabel(e.role) });
    }
  }

  const rawNodes: RawResearchNode[] = notes.map((n) => ({
    id: n.relPath,
    kind: "doc",
    verdict: n.verdict,
    items: n.items,
    name: n.name,
    detail: n.title || n.relPath,
    cls: n.cls || "Note",
    status: n.status,
    note: n,
  }));

  for (const [run, rows] of byRun) {
    const attempts = rows.toSorted((a, b) => String(b.startedAt ?? "").localeCompare(String(a.startedAt ?? "")));
    const live = attempts.some((a) => !TERMINAL.has(a.status));
    if (!showRuns && !cited.has(run) && !live && !mine.has(run)) continue;
    const latest = attempts[0]!;
    rawNodes.push({
      id: runId(run),
      kind: "run",
      name: latest.runName || run,
      status: latest.status,
      latest,
      attempts,
      mine: mine.has(run),
    });
  }

  const seen = new Set<string>();
  const unique = links.filter((l) => {
    const key = [l.from, l.to].join("\n") + l.role;
    return seen.has(key) ? false : (seen.add(key), true);
  });
  return citations(rawNodes, unique);
}

/** Split a selected node's connections cleanly into Upstream (Cites) vs Downstream (Informs). */
export function splitLineage<TNode>(selectedId: string, related: readonly RelatedEdge<TNode>[]) {
  const upstream: RelatedEdge<TNode>[] = [];
  const downstream: RelatedEdge<TNode>[] = [];
  for (const entry of related) {
    if (entry.link.from === selectedId) upstream.push(entry);
    else downstream.push(entry);
  }
  return { upstream, downstream };
}

export function buildResearchModel(
  notes: readonly NoteRecord[],
  edges: readonly EdgeRecord[],
  executions: readonly ExecutionRecord[],
  mine: ReadonlySet<string>,
  showRuns: boolean,
  now = Date.now(),
) {
  const graph = buildGraph(notes, edges, executions, mine, showRuns);
  const nodes: ResearchNode[] = graph.nodes.map((n) =>
    n.kind === "run"
      ? {
          ...n,
          progress: runState(n.status ?? "", []),
          detail: [n.latest?.experimentName, age(n.latest?.startedAt, now)].filter(Boolean).join(" · "),
        }
      : n,
  );

  const linkCount = new Map<string, number>();
  const citedByRun = new Map<string, string[]>();
  const byId = new Map(nodes.map((n) => [n.id, n]));
  for (const l of graph.links) {
    linkCount.set(l.from, (linkCount.get(l.from) ?? 0) + 1);
    linkCount.set(l.to, (linkCount.get(l.to) ?? 0) + 1);
    if (l.to.startsWith("run:")) {
      const src = byId.get(l.from);
      if (src) citedByRun.set(l.to, [...(citedByRun.get(l.to) ?? []), src.name]);
    }
  }

  const docNodes = nodes.filter((n) => n.kind === "doc");
  const runNodes = nodes.filter((n) => n.kind === "run");
  const liveRuns = runNodes.filter((n) => !TERMINAL.has(n.status ?? ""));

  const decisions = docNodes.filter((n) => n.cls === "Decision");
  const openDecisions = decisions.filter((n) => (n.status ?? "open") === "open");
  const madeDecisions = decisions.length - openDecisions.length;

  const hypotheses = docNodes.filter((n) => n.cls === "Hypothesis");
  const supportedHypotheses = hypotheses.filter((n) => n.verdict === "supported");
  const refutedHypotheses = hypotheses.filter((n) => n.verdict === "refuted");
  const unsettledHypotheses = hypotheses.filter((n) => n.verdict === "unsettled");

  const milestones = docNodes.filter((n) => n.cls === "Milestone");
  const metMilestones = milestones.filter((n) => n.status === "met");
  const missedMilestones = milestones.filter((n) => n.status === "missed");

  const findings = docNodes.filter((n) => n.cls === "Finding");
  const todos = docNodes.filter((n) => n.cls === "Todo");
  const todoDone = todos.reduce((sum, n) => sum + (n.items?.done ?? 0), 0);
  const todoOpen = todos.reduce((sum, n) => sum + (n.items?.open ?? 0), 0);
  const todoBlocked = todos.reduce((sum, n) => sum + (n.items?.blocked ?? 0), 0);
  const todoTotal = todoDone + todoOpen + todoBlocked;

  const needsYou = [...openDecisions, ...unsettledHypotheses];
  const activeRuns = runNodes
    .toSorted((a, b) => {
      const aLive = TERMINAL.has(a.status ?? "") ? 1 : 0;
      const bLive = TERMINAL.has(b.status ?? "") ? 1 : 0;
      return aLive - bLive || String(b.latest?.startedAt ?? "").localeCompare(String(a.latest?.startedAt ?? ""));
    })
    .map((n) => ({
      node: n,
      citedBy: citedByRun.get(n.id) ?? [],
    }));

  const counts = {
    all: nodes.length,
    docs: docNodes.length,
    runs: runNodes.length,
    liveRuns: liveRuns.length,
    openDecisions: openDecisions.length,
    unsettledHypotheses: unsettledHypotheses.length,
    needsYou: needsYou.length,
    hypotheses: hypotheses.length,
    milestones: milestones.length,
    metMilestones: metMilestones.length,
    missedMilestones: missedMilestones.length,
    supportedHypotheses: supportedHypotheses.length,
    refutedHypotheses: refutedHypotheses.length,
    findings: findings.length,
    todoDone,
    todoTotal,
  };

  const headlineParts = [
    counts.openDecisions > 0 && `${counts.openDecisions} open decision${counts.openDecisions === 1 ? "" : "s"}`,
    counts.liveRuns > 0 && `${counts.liveRuns} live run${counts.liveRuns === 1 ? "" : "s"}`,
    counts.milestones > 0 && `${counts.metMilestones}/${counts.milestones} milestones met`,
  ].filter(Boolean);
  const headline =
    headlineParts.length > 0
      ? headlineParts.join(" · ")
      : `${counts.docs} knowledge doc${counts.docs === 1 ? "" : "s"} · ${counts.runs} run${counts.runs === 1 ? "" : "s"}`;

  const metrics = [
    {
      key: "milestones",
      label: "Milestones",
      value: counts.milestones > 0 ? `${counts.metMilestones} / ${counts.milestones} met` : "None",
      sub:
        counts.milestones > 0
          ? [
              counts.missedMilestones > 0 && `${counts.missedMilestones} missed`,
              `${counts.milestones - counts.metMilestones - counts.missedMilestones} open`,
            ]
              .filter(Boolean)
              .join(" · ")
          : "No milestones recorded",
      tone: counts.missedMilestones > 0 ? "warning" : counts.metMilestones > 0 ? "success" : "neutral",
    },
    {
      key: "hypotheses",
      label: "Hypotheses",
      value:
        counts.hypotheses > 0
          ? `${counts.supportedHypotheses} supported · ${counts.refutedHypotheses} refuted`
          : "None",
      sub:
        counts.hypotheses > 0
          ? `${counts.unsettledHypotheses} unsettled · ${counts.hypotheses - counts.supportedHypotheses - counts.refutedHypotheses - counts.unsettledHypotheses} open`
          : "No hypotheses recorded",
      tone: counts.hypotheses > 0 ? "accent" : "neutral",
    },
    {
      key: "decisions",
      label: "Open Decisions",
      value: counts.openDecisions > 0 ? `${counts.openDecisions} waiting on you` : "All resolved",
      sub: madeDecisions > 0 ? `${madeDecisions} made` : "Review open options",
      tone: counts.openDecisions > 0 ? "warning" : "success",
    },
    {
      key: "runs",
      label: "Molab Runs",
      value:
        counts.liveRuns > 0
          ? `${counts.liveRuns} running`
          : counts.runs > 0
            ? `${counts.runs} recorded`
            : "Idle",
      sub: activeRuns[0]?.node
        ? `${activeRuns[0].node.name} · ${activeRuns[0].node.latest?.experimentName || activeRuns[0].node.status}`
        : "No runs cited yet",
      tone: counts.liveRuns > 0 ? "accent" : "neutral",
    },
  ];

  const priority = (n: ResearchNode) => {
    if (n.kind === "run" && !TERMINAL.has(n.status ?? "")) return 0;
    if (n.cls === "Decision" && (n.status ?? "open") === "open") return 1;
    if (n.cls === "Hypothesis" && n.verdict === "unsettled") return 2;
    if (n.cls === "Finding") return 3;
    if (n.kind === "run") return 4;
    return 5;
  };
  const indexItems = nodes
    .toSorted((a, b) => priority(a) - priority(b) || (a.rank ?? 0) - (b.rank ?? 0) || a.name.localeCompare(b.name))
    .map((n) => ({
      id: n.id,
      node: n,
      kindLabel: n.kind === "run" ? "Run" : (n.cls ?? "Note"),
      statusLabel: n.kind === "run" ? (n.status ?? "") : (n.verdict ?? n.status ?? (n.progress?.label || "active")),
      links: linkCount.get(n.id) ?? 0,
      updated: age(n.kind === "run" ? n.latest?.startedAt : n.note?.updatedAt, now),
    }));

  return {
    nodes,
    links: graph.links,
    counts,
    headline,
    metrics,
    needsYou,
    activeRuns,
    recentFindings: findings.slice(0, 4),
    indexItems,
  };
}
