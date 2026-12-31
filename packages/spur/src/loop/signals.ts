/**
 * What tells the chief to look before the time of its next report: measures
 * of the run, not judgements. Pure, over what `take` in ./chief.ts reads of
 * the run once a minute.
 */
export interface Look {
  /** Now, and for how long each of these has been so, in minutes. */
  now: number;
  places: number;
  /** Places in use at the looks of the last while, the newest last. */
  used: readonly number[];
  /** Items that could go on if there were a place or a word for them. */
  waiting: number;
  /** Green items not merged yet, and how long the first of them waits. */
  green: number;
  greenFor: number;
  /** What waits for a lead, by area: how many matters, and how long the first. */
  leads: readonly { area: string; matters: number; forMin: number }[];
  /** How long the target branch has failed its complete suites; undefined while it passes. */
  redFor?: number;
  /** Outcomes of the last attempts, the newest last. */
  outcomes: readonly string[];
  /** Files that keep items from being written, with how many each. */
  files: Readonly<Record<string, number>>;
  areas: readonly { id: string; open: number; merged: number }[];
  /** How often each item was repaired so far. */
  repairs?: Readonly<Record<string, number>>;
  /** Tokens the agents of each step read, and how many agents they were. */
  read?: Readonly<Record<string, { agents: number; tokens: number }>>;
}

/** Looks over which the use of the places counts. */
export const LOOKS = 15;

export interface Signal {
  /** The same cause has the same key: it is told once, until it has passed. */
  key: string;
  text: string;
}

export function signalsOf(look: Look): Signal[] {
  const out: Signal[] = [];
  const say = (key: string, text: string) => void out.push({ key, text });
  const average = look.used.reduce((sum, n) => sum + n, 0) / Math.max(look.used.length, 1);
  if (look.used.length >= LOOKS && look.waiting > 0 && average < look.places * 0.6) say("idle", `only ${average.toFixed(1)} of ${look.places} places were used in the last ${look.used.length} minutes, while ${look.waiting} items wait`);
  if (look.green > 0 && (look.greenFor >= 30 || look.green >= Math.max(6, look.places / 4))) say("merge", `${look.green} finished branches wait for their merge, the first for ${Math.round(look.greenFor)} minutes`);
  for (const { area, matters, forMin } of look.leads) if (forMin >= 15) say(`lead:${area}`, `${matters} matters wait for the lead of ${area}, the first for ${Math.round(forMin)} minutes`);
  if (look.redFor !== undefined && look.redFor >= 30) say("red", `the target branch has failed its complete suites for ${Math.round(look.redFor)} minutes`);
  const last = look.outcomes.slice(-10);
  const lost = last.filter((one) => one !== "merged").length;
  if (last.length >= 6 && lost >= last.length / 2) say("rework", `${lost} of the last ${last.length} attempts did not end in a merge`);
  for (const [path, items] of Object.entries(look.files)) if (items >= 3) say(`file:${path}`, `${items} items wait for others that change ${path}`);
  const most = Math.max(...look.areas.map(({ merged }) => merged), 0);
  for (const { id, open, merged } of look.areas) if (most >= 4 && open > 0 && merged === 0) say(`area:${id}`, `nothing of area ${id} was merged yet, while another area has ${most}`);
  const often = Object.entries(look.repairs ?? {}).filter(([, times]) => times > 2);
  if (often.length >= 2) say("repairs", `${often.length} items were repaired more than twice: ${often.map(([slug, times]) => `${slug} ${times}`).join(", ")}`);
  const { impl, ...others } = look.read ?? {};
  if (impl !== undefined && impl.agents >= 3)
    for (const [step, { tokens }] of Object.entries(others)) if (tokens > impl.tokens) say(`cost:${step}`, `the ${step} agents read ${(tokens / impl.tokens).toFixed(1)} times as many tokens as those that wrote the code`);
  return out;
}
