/** Tack profile template rules. Pure: no runtime imports. */

/** Bundles Tack no longer ships. A profile made by an older Tack may list them, and nothing provides them any more. */
export const RETIRED_BUNDLES: readonly string[] = ["@tack/workflows", "@tack/question", "@tack/research-jobs", "@tack/reproduce", "@tack/molvis"];

/** Why a profile cannot serve: a bundle of its own template did not load. Undefined when they all did; a bundle the user added only warns. */
export function brokenTemplate(name: string, template: readonly string[], skipped: readonly { packageName: string; reason: string }[]): string | undefined {
  const lost = skipped.filter(({ packageName }) => template.includes(packageName));
  if (lost.length === 0) return undefined;
  return `tack: the "${name}" profile cannot start without its own bundles; run \`npm run setup\` in the Tack checkout, or reinstall Tack:\n${lost.map(({ packageName, reason }) => `  ${packageName}: ${reason}`).join("\n")}`;
}

/**
 * The bundle list a Tack-template profile should have: the template's bundles
 * first, in template order, then every user-added bundle in its existing order.
 * Retired bundles go. A profile without a template passes an empty one.
 * @returns the reconciled list, or `undefined` when `current` is already correct.
 */
export function reconcileTemplateBundles(current: readonly string[], template: readonly string[]): string[] | undefined {
  const extras: string[] = [];
  for (const bundle of current) {
    if (template.includes(bundle) || extras.includes(bundle) || RETIRED_BUNDLES.includes(bundle)) continue;
    extras.push(bundle);
  }
  const next = [...template, ...extras];
  const same = next.length === current.length && next.every((bundle, index) => bundle === current[index]);
  return same ? undefined : next;
}
