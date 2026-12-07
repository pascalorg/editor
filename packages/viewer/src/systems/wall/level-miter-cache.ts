import { calculateLevelMiters, type WallMiterData, type WallNode } from '@pascal-app/core'

// Progressive rebuilds span frames (initial hydration uses an 8 ms budget;
// interactive bulk edits also cap at 8 walls). The miter solution is stable
// between input changes, so cache it by the exact data the miters depend on.
//
// The comparison is exact (no hashing): a stale hit would silently render wrong
// joints, and 7 numeric compares × N walls is microseconds — far cheaper than
// the risk.
type LevelMiterCacheEntry = { walls: WallNode[]; data: WallMiterData }
const levelMiterCache = new Map<string, LevelMiterCacheEntry>()

export function sameMiterInputs(a: WallNode[], b: WallNode[]): boolean {
  if (a === b) return true
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]
    const y = b[i]
    if (x === y) continue
    if (!x || !y) return false
    if (
      x.id !== y.id ||
      x.start[0] !== y.start[0] ||
      x.start[1] !== y.start[1] ||
      x.end[0] !== y.end[0] ||
      x.end[1] !== y.end[1] ||
      x.thickness !== y.thickness ||
      x.curveOffset !== y.curveOffset ||
      x.justification !== y.justification ||
      x.frontSide !== y.frontSide ||
      x.backSide !== y.backSide
    ) {
      return false
    }
  }
  return true
}

export function getCachedLevelMiters(levelId: string, levelWalls: WallNode[]): WallMiterData {
  const cached = levelMiterCache.get(levelId)
  if (cached && sameMiterInputs(cached.walls, levelWalls)) {
    cached.walls = levelWalls
    return cached.data
  }

  const data = calculateLevelMiters(levelWalls)
  levelMiterCache.set(levelId, { walls: levelWalls, data })
  return data
}

/**
 * The cache is module-level, so it outlives any single mount. Editor teardown
 * resets the other shared singletons; without the same reset a remount in the
 * same tab keeps every previous level's walls reachable.
 */
export function clearLevelMiterCache(): void {
  levelMiterCache.clear()
}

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
