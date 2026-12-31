/**
 * Where the time and the tokens of one run went: how long commands ran and how
 * long the model was asked, how often, and what each kind of command took.
 * It hears what the app-server tells anyway and asks nothing of its own.
 */
import { type AgentProfile, detailOf, type ToolUse } from "@tack/devkit";
import type { ThreadItem, ThreadTokenUsage } from "@tack/harness/codex";

type Total = ThreadTokenUsage["total"];

/** What a call is, how it ended and what it printed; undefined for what is no call. */
function callOf(item: ThreadItem): { name: string; failed: boolean; chars: number; ms?: number | null } | undefined {
  if (item.type === "commandExecution") return { name: detailOf(item.command), failed: item.exitCode !== 0, chars: item.aggregatedOutput?.length ?? 0, ms: item.durationMs };
  if (item.type === "mcpToolCall") return { name: `${item.server}.${item.tool}`, failed: item.error != null, chars: item.result == null ? 0 : JSON.stringify(item.result).length, ms: item.durationMs };
  return undefined;
}

export class Meter {
  private readonly from: number;
  private readonly tools = new Map<string, ToolUse>();
  private readonly open = new Map<string, { item: ThreadItem; at: number }>();
  /** Time with at least one call open, up to when the last one ended. */
  private busy = 0;
  private busySince = 0;
  private base?: Total;
  private total?: Total;
  private requests = 0;
  private lostRequests = 0;
  private first = 0;
  private peak = 0;

  constructor(private readonly now: () => number = Date.now) {
    this.from = now();
  }

  item(event: "started" | "completed", item: ThreadItem): void {
    const call = callOf(item);
    if (call === undefined) return;
    if (event === "started") {
      if (this.open.size === 0) this.busySince = this.now();
      this.open.set(item.id, { item, at: this.now() });
      return;
    }
    const begun = this.open.get(item.id);
    this.count(call, call.ms ?? (begun === undefined ? 0 : this.now() - begun.at));
    if (this.open.delete(item.id) && this.open.size === 0) this.busy += this.now() - this.busySince;
  }

  /** The same totals twice are one request: Codex repeats them. */
  usage({ total, last }: ThreadTokenUsage): void {
    if (total.totalTokens === this.total?.totalTokens) return;
    this.base ??= Object.fromEntries(Object.entries(total).map(([key, value]) => [key, value - ((last ?? total)[key as keyof Total] ?? 0)])) as Total;
    const read = last?.inputTokens ?? total.inputTokens - (this.total ?? this.base).inputTokens;
    this.total = total;
    this.requests += 1;
    if (this.requests === 1) this.first = read;
    this.peak = Math.max(this.peak, read);
  }

  lost(): void {
    this.lostRequests += 1;
  }

  /** As it stands now; what still runs counts up to now. */
  profile(): AgentProfile {
    const now = this.now();
    const tools = new Map([...this.tools].map(([name, use]) => [name, { ...use }]));
    for (const { item, at } of this.open.values()) add(tools, callOf(item)!.name, { calls: 1, failed: 0, ms: now - at, chars: 0 });
    const used = (key: keyof Total): number => (this.total?.[key] ?? 0) - (this.base?.[key] ?? 0);
    return {
      ms: now - this.from,
      toolMs: this.busy + (this.open.size > 0 ? now - this.busySince : 0),
      requests: this.requests,
      lost: this.lostRequests,
      tokens: { input: used("inputTokens"), cached: used("cachedInputTokens"), output: used("outputTokens") },
      first: this.first,
      peak: this.peak,
      tools: Object.fromEntries(tools),
    };
  }

  private count({ name, failed, chars }: { name: string; failed: boolean; chars: number }, ms: number): void {
    add(this.tools, name, { calls: 1, failed: failed ? 1 : 0, ms, chars });
  }
}

function add(tools: Map<string, ToolUse>, name: string, more: ToolUse): void {
  const use = tools.get(name) ?? { calls: 0, failed: 0, ms: 0, chars: 0 };
  tools.set(name, { calls: use.calls + more.calls, failed: use.failed + more.failed, ms: use.ms + more.ms, chars: use.chars + more.chars });
}
