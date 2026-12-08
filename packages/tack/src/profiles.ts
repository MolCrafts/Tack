/** Tack profile template rules. Pure: no runtime imports. */

/**
 * The bundle list a Tack-template profile should have: the template's bundles
 * first, in template order, then every user-added bundle in its existing order.
 * @returns the reconciled list, or `undefined` when `current` is already correct.
 */
export function reconcileTemplateBundles(current: readonly string[], template: readonly string[]): string[] | undefined {
  const extras: string[] = [];
  for (const bundle of current) {
    if (template.includes(bundle) || extras.includes(bundle)) continue;
    extras.push(bundle);
  }
  const next = [...template, ...extras];
  const same = next.length === current.length && next.every((bundle, index) => bundle === current[index]);
  return same ? undefined : next;
}
