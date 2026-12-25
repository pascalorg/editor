import { verticalLevelIndexes } from '../intent/graph'
import { isImmutableNodeRecord, queryWalls } from '../runtime/node-queries'
import type { AnyNode, SlabNode } from '../schema'
import { isNativeWall } from '../schema/element-base-kinds'
import { getLevelElevations } from '../services/storey'
import { getCachedLevelMiters } from '../systems/wall/level-miter-cache'
import { getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { liftedManualSlab } from './floor-construction-lift'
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
  const body = liftedManualSlab(nodes, slab)
  const elevations = getLevelElevations(nodes)
  const floor = elevations.get(slab.parentId)?.baseY ?? 0
  const cuts: Ring[] = []
  let miters = bySnapshot.get(nodes)
  if (!miters) {
    miters = new Map()
    if (isImmutableNodeRecord(nodes)) bySnapshot.set(nodes, miters)
  }
  for (const id of candidates) {
    const wall = nodes[id]
    const member = indexes.members.get(id)
    if (!isNativeWall(wall) || wall.parentId === slab.parentId || !wall.top || !member) continue
    const { topY: top, baseY: base } = member
    if (top <= floor + body.elevation + 0.001 || base >= floor + body.elevation - body.thickness)
      continue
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
    if (footprint.length >= 3) cuts.push(footprint)
  }
  return cuts
}
