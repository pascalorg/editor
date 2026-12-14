import { verticalLevelIndexes } from '../intent/graph'
import { queryNodes } from '../runtime/node-queries'
import type { AnyNode, SlabNode, WallNode } from '../schema'
import { getLevelElevations } from '../services/storey'
import { calculateLevelMiters, getWallPlanFootprint } from '../systems/wall/wall-footprint'
import { liftedManualSlab } from './floor-construction-lift'
import type { Ring } from './polygon-boolean'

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
  const miters = new Map<string, ReturnType<typeof calculateLevelMiters>>()
  for (const id of candidates) {
    const wall = nodes[id]
    if (wall?.type !== 'wall' || wall.parentId === slab.parentId || wall.top?.value === undefined)
      continue
    const top = (elevations.get(wall.parentId!)?.baseY ?? 0) + wall.top.value
    const base = top - (wall.height ?? 0)
    if (top <= floor + body.elevation + 0.001 || base >= floor + body.elevation - body.thickness)
      continue
    const levelId = wall.parentId!
    let levelMiters = miters.get(levelId)
    if (!levelMiters) {
      levelMiters = calculateLevelMiters(
        queryNodes<WallNode>(nodes, { type: 'wall', parentId: levelId }),
      )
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
