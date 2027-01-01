import { isDrapedSurface } from '../../lib/site-flatwork'
import { resolveSiteTerrainVersion } from '../../lib/terrain-version'
import { queryNodes } from '../../runtime/node-queries'
import type { AnyNode } from '../../schema'
import { isNativeSlab } from '../../schema/element-base-kinds'

type Nodes = Record<string, AnyNode>

/** What of each kind moves the ground of a Terrain v2 site. */
const GROUND_FIELDS: Partial<Record<AnyNode['type'], readonly string[]>> = {
  site: ['terrainVersion'],
  'terrain-tile': ['parentId', 'ix', 'iz', 'step', 'heights'],
  'terrain-break': ['parentId', 'line', 'left', 'right'],
  ramp: ['parentId', 'terrainMode', 'terrainEffect'],
}

/** What of each kind moves the frame a storey reads that ground in. */
const FRAME_FIELDS: Partial<Record<AnyNode['type'], readonly string[]>> = {
  building: ['parentId', 'position', 'rotation', 'children', 'groundLevelId'],
  level: ['parentId', 'height', 'baseElevation', 'level'],
}

function changed(
  before: AnyNode | undefined,
  after: AnyNode | undefined,
  fields: Partial<Record<AnyNode['type'], readonly string[]>>,
): boolean {
  const type = before?.type ?? after?.type
  const compared = type && fields[type]
  if (!compared) return false
  if (before?.type !== after?.type) return true
  return compared.some((key) => before![key as keyof AnyNode] !== after![key as keyof AnyNode])
}

/**
 * Whether an edit moved the ground, or a storey over it, by something other than the lot's own
 * heightfield. A frame counts only where the ground reaches past the storey at the datum: on
 * Terrain v2, or under a surface draped on it.
 */
export function terrainFrameChanged(
  nodes: Nodes,
  previous: Nodes,
  changedIds: Iterable<string>,
): boolean {
  let framed = false
  for (const id of changedIds) {
    if (previous[id] === nodes[id]) continue
    if (changed(previous[id], nodes[id], GROUND_FIELDS)) return true
    framed ||= changed(previous[id], nodes[id], FRAME_FIELDS)
  }
  if (!framed) return false
  return (
    resolveSiteTerrainVersion(nodes) === 2 ||
    queryNodes(nodes, { type: 'slab' }).some((slab) => isNativeSlab(slab) && isDrapedSurface(slab))
  )
}
