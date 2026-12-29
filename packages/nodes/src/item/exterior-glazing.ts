import type { ItemNode } from '@pascal-app/core'

const EXTERIOR_GLAZING_CATEGORIES = new Set([
  'curtain wall',
  'envelope',
  'architecture',
  'exoskeleton',
])

/**
 * Whether the item's transparent glazing faces the outside, so it takes the opening-pane
 * distance treatment (clear near, reflective far) instead of interior vitrine glass. Explicit
 * `metadata.exteriorGlazing` wins; otherwise building shells and façade categories opt in.
 */
export function isItemExteriorGlazing(
  node: Pick<ItemNode, 'metadata' | 'transversal'> & { asset: Pick<ItemNode['asset'], 'category'> },
): boolean {
  const flag = (node.metadata as { exteriorGlazing?: unknown } | undefined)?.exteriorGlazing
  if (flag === true) return true
  if (flag != null) return false
  return node.transversal === 'envelope' || EXTERIOR_GLAZING_CATEGORIES.has(node.asset.category)
}
