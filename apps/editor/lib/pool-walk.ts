import { type AnyNode, type AnyNodeDefinition, isNativeSlab, type Plugin } from '@pascal-app/core'
import { groundOpeningOwner, ownedPitFloorY } from '@pascal-app/nodes'
import type { GroundOpening, GroundOpeningContext, ViewerContribution } from '@pascal-app/viewer'

/** The plugin's water. It is only drawn: the basin under it is what a walker stands on. */
const WATER = new Set([
  'pool-water',
  'pool-preview-water',
  'pool-spillover-water-sheet',
  'pool-connection-water-passage',
  'waterfall-receiving-water',
  'waterfall-water-sheet',
  'waterfall-flow-lines',
])
const isWater = (name: string) => WATER.has(name) || name.startsWith('waterfall-bubble-cloud-')

/**
 * The plugin mirrors the outline of each basin and channel into a recessed slab that has no floor
 * (`groundOpeningOwner` tells whose it is). The floor is where the record of the pool has it, as the
 * ground is drawn open over it, and where it is drawn for one that does not say.
 */
function groundOpenings(node: AnyNode, { nodes, bottomOf }: GroundOpeningContext): GroundOpening[] {
  const openings: GroundOpening[] = []
  for (const slab of Object.values(nodes)) {
    if (!isNativeSlab(slab) || slab.recessed !== true || slab.visible === false) continue
    if (slab.parentId !== node.parentId || groundOpeningOwner(slab) !== node.id) continue
    const drawn = bottomOf(node.id)
    if (drawn === null) continue
    openings.push({ outline: slab.polygon, floor: ownedPitFloorY(nodes, slab) ?? drawn })
  }
  return openings
}

function walkable(definition: AnyNodeDefinition): AnyNodeDefinition {
  const existing = definition.extensions?.['pascal:viewer'] as ViewerContribution | undefined
  const viewer: ViewerContribution = {
    excludedColliderMeshes: isWater,
    groundOpenings,
    ...existing,
  }
  return {
    ...definition,
    extensions: { ...definition.extensions, 'pascal:viewer': viewer },
  } as AnyNodeDefinition
}

/**
 * Until `@pascal-app/plugin-pool` tells the viewer itself what of it is walked on, it is attached
 * where the app registers the plugin, so that the viewer names neither its meshes nor its slabs.
 */
export function withPoolWalk(plugin: Plugin): Plugin {
  return plugin.nodes ? { ...plugin, nodes: plugin.nodes.map(walkable) } : plugin
}
