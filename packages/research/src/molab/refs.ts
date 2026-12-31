/**
 * `molab:` references. Molab's identity scheme: refs name entities by id, never
 * by path. A run ref names its experiment, not its project.
 */
const SCHEME = "molab:";

export const projectRef = (project: string): string => `${SCHEME}project/${project}`;
export const experimentRef = (experiment: string): string => `${SCHEME}experiment/${experiment}`;
export const runRef = (experiment: string, run: string): string => `${experimentRef(experiment)}/run/${run}`;
export const executionRef = (experiment: string, run: string, execution: string): string => `${runRef(experiment, run)}/execution/${execution}`;

/** molab's grammar of one kind of ref (`workspace/refs.py`): its names, each with one id. */
const pattern = (...names: string[]): RegExp => new RegExp(`^${SCHEME}${names.map((name) => `${name}/((?!\\.{1,2}(?:/|$))[^/\\s?#]+)`).join("/")}$`);

const ASSET_REF = pattern("asset");

/** Whether `ref` names a registered asset (`molab:asset/<id>`): a product a document can cite and molab's viewers can open. */
export const isAssetRef = (ref: string): boolean => ASSET_REF.test(ref);

/** The asset id an asset ref names; throws on any other ref. */
export function assetIdOf(ref: string): string {
  if (!isAssetRef(ref)) throw new Error(`not a molab asset ref: ${ref}. Write it as molab:asset/<asset id> (molab_read_outputs lists an attempt's assets).`);
  return ref.slice(`${SCHEME}asset/`.length);
}

export interface ParsedRef {
  project?: string;
  experiment?: string;
  run?: string;
  execution?: string;
}

/** A ref as earlier versions of @tack/lab wrote it, with the project in front of the experiment, in the form molab reads. Documents on disk still have them. */
export const canonicalRef = (ref: string): string => ref.replace(/^molab:project\/[^/]+\/(?=experiment\/)/, SCHEME);

const PATTERNS: [RegExp, (match: RegExpMatchArray) => ParsedRef][] = [
  [pattern("project"), (m) => ({ project: m[1]! })],
  [pattern("experiment"), (m) => ({ experiment: m[1]! })],
  [pattern("experiment", "run"), (m) => ({ experiment: m[1]!, run: m[2]! })],
  [pattern("experiment", "run", "execution"), (m) => ({ experiment: m[1]!, run: m[2]!, execution: m[3]! })],
];

/** Parse a project / experiment / run / execution ref; throws on anything else. */
export function parseRef(ref: string): ParsedRef {
  for (const [shape, build] of PATTERNS) {
    const match = canonicalRef(ref).match(shape);
    if (match !== null) return build(match);
  }
  throw new Error(
    `not a molab project, experiment, run or execution ref: ${ref}. ` +
      "Write it as molab:project/<project id>, molab:experiment/<experiment id>, " +
      "molab:experiment/<experiment id>/run/<run id> or …/run/<run id>/execution/<execution id>; " +
      "ids, not names or paths (molab_context lists them).",
  );
}
