import { ProceduralItemNode } from './node'
import { type QueryNodes, validateProceduralPlacement } from './query'
import type { Recipe, Vec3 } from './recipe'

export function prepareProceduralPlacement(
  recipe: Recipe,
  nodes: QueryNodes,
  placement: {
    parentId: string
    position: Vec3
    side?: 'front' | 'back'
    parameters?: Record<string, number>
  },
) {
  const parent = nodes[placement.parentId]
  const hostType =
    recipe.mounting?.attachTo === 'ceiling' ? 'ceiling' : recipe.mounting ? 'wall' : 'level'
  if (!parent || parent.type !== hostType) throw new Error(`Choose a ${hostType} for this design`)
  const node = ProceduralItemNode.parse({
    recipe,
    name: recipe.name,
    parentId: parent.id,
    position: placement.position,
    parameters: placement.parameters,
    ...(recipe.mounting?.attachTo === 'wall-side'
      ? { wallId: parent.id, side: placement.side ?? 'front' }
      : {}),
  })
  validateProceduralPlacement(node, nodes)
  return node
}
