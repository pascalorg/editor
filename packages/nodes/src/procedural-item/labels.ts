import type { AnyNode } from '@pascal-app/core'
import type { ProceduralItemNode } from '@pascal-app/core/procedural-items'
import type { ThingLabels } from '@pascal-app/viewer'

/** What a recipe is called, filed under and made of. */
export function proceduralItemLabels(node: AnyNode): ThingLabels {
  const { name, recipe } = node as ProceduralItemNode
  const { classification, parts } = recipe
  return {
    names: [name, recipe.name],
    category: classification?.category,
    tags: [...(classification?.tags ?? []), ...(classification?.functionTags ?? [])],
    parts,
  }
}
