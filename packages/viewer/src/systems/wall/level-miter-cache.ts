import type { WallMiterData } from '@pascal-app/core'

export { clearLevelMiterCache, getCachedLevelMiters, sameMiterInputs } from '@pascal-app/core'

const adjacency = new WeakMap<WallMiterData, Map<string, Set<string>>>()

/** Reuse the spatially solved junctions; a drain wave only visits its local neighbours. */
export function getMiterAdjacentWallIds(
  data: WallMiterData,
  dirty: ReadonlySet<string>,
): Set<string> {
  let byWall = adjacency.get(data)
  if (!byWall) {
    byWall = new Map()
    for (const junction of data.junctions.values()) {
      for (const a of junction.connectedWalls) {
        let neighbours = byWall.get(a.wall.id)
        if (!neighbours) {
          neighbours = new Set()
          byWall.set(a.wall.id, neighbours)
        }
        for (const b of junction.connectedWalls) {
          if (a.wall.id === b.wall.id) continue
          if (a.endType === 'passthrough' && b.endType === 'passthrough') continue
          neighbours.add(b.wall.id)
        }
      }
    }
    adjacency.set(data, byWall)
  }
  const result = new Set<string>()
  for (const id of dirty) {
    for (const neighbour of byWall.get(id) ?? []) result.add(neighbour)
  }
  return result
}
