import {
  type AnyNode,
  getLevelElevations,
  heightAt,
  isNativeSlab,
  queryNodes,
  type SlabNode,
  sceneRegistry,
  type TerrainField,
} from '@pascal-app/core'
import { ownBounds } from './compiled-parts'

type Nodes = Readonly<Record<string, AnyNode>>
type Ring = Array<[number, number]>

/**
 * The pool plugin's water surfaces. It takes them out of picking (`raycast` is a no-op) because
 * water is only drawn; a collider copied from their geometry would hold the player on the surface.
 */
const WATER_MESHES = new Set([
  'pool-water',
  'pool-preview-water',
  'pool-spillover-water-sheet',
  'pool-connection-water-passage',
  'waterfall-receiving-water',
  'waterfall-water-sheet',
  'waterfall-flow-lines',
])

export function isPoolWaterMesh(name: string): boolean {
  return WATER_MESHES.has(name) || name.startsWith('waterfall-bubble-cloud-')
}

/** Where the pool plugin names the pool (or `pool-connection:` joint) an opening slab stands for. */
const OPENING_FOR = 'poolGroundOpeningFor'

/** The world height of the floor a walker would meet inside the pit, or `null` if it has none. */
function pitFloor(pit: SlabNode, elevations: ReturnType<typeof getLevelElevations>): number | null {
  const owner = pit.metadata?.[OPENING_FOR]
  if (typeof owner === 'string') {
    const root = sceneRegistry.nodes.get(owner.replace('pool-connection:', ''))
    if (!root) return null
    root.updateWorldMatrix(true, true)
    const { min } = ownBounds(root)
    return Number.isFinite(min.y) ? min.y : null
  }
  // Holes take the slab's own floor away, so it is an opening for the eye only.
  if (pit.holes.length > 0) return null
  return (elevations.get(pit.parentId ?? '')?.baseY ?? 0) + pit.elevation
}

/**
 * The rings of basins dug into the ground: a pool mirrors its outline into a recessed slab, which
 * the site renderer draws the ground open over. Without the same opening here the ground sheet
 * spans the basin and holds the walker at the water line. As in the renderer the outline is read
 * in the Site's plan. The ground stays closed wherever no floor lies under it to land on: an
 * opening with nothing in it, a pool on a podium, a pool that is not mounted yet.
 */
export function poolGroundOpenings(nodes: Nodes, field: TerrainField | null): Ring[] {
  const pits = queryNodes<SlabNode>(nodes, { type: 'slab' }).filter(
    (slab) =>
      isNativeSlab(slab) &&
      slab.recessed === true &&
      slab.visible !== false &&
      slab.polygon.length >= 3,
  )
  if (pits.length === 0) return []
  const elevations = getLevelElevations(nodes as Parameters<typeof getLevelElevations>[0])
  const rings: Ring[] = []
  for (const pit of pits) {
    const floor = pitFloor(pit, elevations)
    const ground = field ? Math.min(...pit.polygon.map(([x, z]) => heightAt(field, x, z))) : 0
    if (floor === null || floor >= ground) continue
    rings.push(pit.polygon.map(([x, z]) => [x, z]))
  }
  return rings
}
