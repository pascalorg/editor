import type { AnyNode, ItemNode } from '@pascal-app/core'
import type { ThingLabels } from '@pascal-app/viewer'

/** What the catalog calls an item and files it under. */
export function itemLabels(node: AnyNode): ThingLabels {
  const item = node as ItemNode
  // An export takes what the scene holds: it must not fail for a piece that lost its asset.
  const asset: Partial<ItemNode['asset']> = item.asset ?? {}
  return {
    names: [item.name, asset.name],
    category: asset.category,
    tags: [...(asset.tags ?? []), ...(asset.functionTags ?? [])],
  }
}
