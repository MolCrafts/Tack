/**
 * A Plan's segments as `@tack/lab` appends them (packages/lab/src/plan.ts):
 * the body it was created with, then one segment per marker comment
 * `<!-- tack:plan-segment n=… at=… by=… session=… -->`. The browser copy of
 * that parser; tests/unit/lab-plan.test.ts keeps the two in step.
 */
export interface ClientPlanSegment {
  n: number;
  body: string;
  at?: string;
  by?: string;
}

const SEGMENT = /^<!-- tack:plan-segment n=(\d+)((?: [a-z]+=[^\s>]+)*) -->[ \t]*$/gmu;

export function planSegments(narrative: string): ClientPlanSegment[] {
  const marks = [...narrative.matchAll(SEGMENT)];
  const segments: ClientPlanSegment[] = [{ n: 1, body: narrative.slice(0, marks[0]?.index ?? narrative.length).trim() }];
  marks.forEach((mark, i) => {
    const attrs = Object.fromEntries([...(mark[2] ?? "").matchAll(/ ([a-z]+)=([^\s>]+)/gu)].map((m) => [m[1]!, m[2]!]));
    const body = narrative.slice(mark.index + mark[0].length, marks[i + 1]?.index ?? narrative.length).trim();
    segments.push({ n: segments.length + 1, body, ...(attrs.at !== undefined && { at: attrs.at }), ...(attrs.by !== undefined && { by: decodeURIComponent(attrs.by) }) });
  });
  return segments;
}
