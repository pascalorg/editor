import { type AnyNode, type AnyNodeDefinition, isNativeSlab, type Plugin } from '@pascal-app/core'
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
 * The plugin mirrors the outline of each basin and channel into a recessed slab that has no floor,
 * and leaves in `metadata.poolGroundOpeningFor` of the slab whose it is: the id of a pool, or
 * `pool-connection:` and the id of a joint.
 */
function standsFor(slab: AnyNode, id: string) {
  const owner = (slab.metadata as Record<string, unknown> | undefined)?.poolGroundOpeningFor
  return owner === id || owner === `pool-connection:${id}`
}

function groundOpenings(node: AnyNode, { nodes, bottomOf }: GroundOpeningContext): GroundOpening[] {
  const openings: GroundOpening[] = []
  for (const slab of Object.values(nodes)) {
    if (!isNativeSlab(slab) || slab.recessed !== true || slab.visible === false) continue
    if (slab.parentId !== node.parentId || !standsFor(slab, node.id)) continue
    const floor = bottomOf(node.id)
    if (floor !== null) openings.push({ outline: slab.polygon, floor })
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
