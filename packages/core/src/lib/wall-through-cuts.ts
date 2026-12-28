import { verticalLevelIndexes } from '../intent/level-index'
import { verticalMembership } from '../intent/vertical-levels'
import { isImmutableNodeRecord, queryWalls, readOnlyNodeRecord } from '../runtime/node-queries'
import type { AnyNode, SlabNode } from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import { getLevelElevations } from '../services/storey'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { liftedManualSlab } from './floor-construction-lift'
import { type CutPublisher, cutRing, cutsOnHost, throughCut } from './host-cuts'
import type { Ring } from './polygon-boolean'

const bySnapshot = new WeakMap<object, Map<string, ReturnType<typeof getCachedLevelMiters>>>()

/** Slabs own these transient cuts; stored holes and the continuous wall stay intact. */
export function wallThroughCuts(slab: SlabNode, nodes: Readonly<Record<string, AnyNode>>): Ring[] {
  if (!slab.parentId || slab.recessed) return []
  const indexes = verticalLevelIndexes(nodes)
  const candidates = new Set([
    ...(indexes.crossedLevels.get(slab.parentId) ?? []),
    ...(indexes.topLevel.get(slab.parentId) ?? []),
  ])
  if (!candidates.size) return []
  nodes = readOnlyNodeRecord(nodes)
  const cuts: Ring[] = []
  for (const id of candidates) {
    const child = nodes[id]
    // Bound floor openings have persistent projections and are already in slab.holes.
    if (!isNativeWall(child)) continue
    for (const cut of cutsOnHost(slab, child, nodes, continuousWallCuts)) {
      if (cut.host.surfaceId === 'top' && cut.depth === 'through') cuts.push(cutRing(cut.shape))
    }
  }
  return cuts
}

export const continuousWallCuts: CutPublisher = (wall, { nodes, host: slab }) => {
  if (
    !isNativeSlab(slab) ||
    !slab.parentId ||
    slab.recessed ||
    !isNativeWall(wall) ||
    wall.parentId === slab.parentId ||
    !wall.top
  )
    return []
  const elevations = getLevelElevations(nodes)
  const member = verticalMembership(wall, nodes, elevations)
  if (!member) return []
  const body = liftedManualSlab(nodes, slab)
  const floor = elevations.get(slab.parentId)?.baseY ?? 0
  const { topY: top, baseY: base } = member
  if (top <= floor + body.elevation + 0.001 || base >= floor + body.elevation - body.thickness)
    return []
  let miters = bySnapshot.get(nodes)
  if (!miters) {
    miters = new Map()
    if (isImmutableNodeRecord(nodes)) bySnapshot.set(nodes, miters)
  }
  const levelId = wall.parentId!
  let levelMiters = miters.get(levelId)
  if (!levelMiters) {
    levelMiters = getCachedLevelMiters(levelId, queryWalls(nodes, levelId))
    miters.set(levelId, levelMiters)
  }
  const footprint = getWallPlanFootprint(wall, levelMiters).map((point): [number, number] => [
    point.x,
    point.y,
  ])
  return footprint.length >= 3 ? [throughCut(slab.id, 'top', footprint)] : []
}
