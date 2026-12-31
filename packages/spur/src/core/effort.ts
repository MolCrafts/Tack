/**
 * How hard an agent thinks. Code decides what the run is worth, so whoever
 * writes, designs or judges it thinks hard; what only leads the run does with
 * less. Unsaid, an engine takes its model's own default, which may be the lowest.
 */
const EFFORTS = ["low", "medium", "high", "xhigh", "max", "ultra"] as const;
export type Effort = (typeof EFFORTS)[number];
export interface Efforts {
  /** Bootstrap, census, ledger and the chief of staff. */
  lead: Effort;
  /** Every other step. */
  code: Effort;
}

/** What the chief may set while the run goes: whoever judges code thinks at least this hard, and the dearest are for a person to choose. */
export const SETTABLE = ["medium", "high", "xhigh"] as const satisfies readonly Effort[];

const LEAD = new Set(["Bootstrap", "Census", "Chief", "Ledger"]);
const DEFAULT: Efforts = { lead: "medium", code: "high" };

/** `args.effort`: `{"lead": …, "code": …}`, either of them, or neither. */
export function effortsOf(args: unknown): Efforts {
  const said = (args as { effort?: unknown } | null | undefined)?.effort ?? {};
  const wrong = typeof said !== "object" || Array.isArray(said) || Object.entries(said).some(([name, value]) => !(name in DEFAULT) || !(EFFORTS as readonly unknown[]).includes(value));
  if (wrong) throw new Error(`spur: effort is {"lead": …, "code": …}, each one of ${EFFORTS.join(", ")}; got ${JSON.stringify(said)}`);
  return { ...DEFAULT, ...said };
}

export const leads = (phase: string): boolean => LEAD.has(phase);
export const effortFor = (phase: string, efforts: Efforts): Effort => (LEAD.has(phase) ? efforts.lead : efforts.code);
