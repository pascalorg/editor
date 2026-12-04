import {
  type AnyNode,
  type AnyNodeId,
  findLevelBelowId,
  getAuthoredLevelElevations,
  queryNodes,
  type RoofNode,
  type WallNode,
  wallAssemblyFinishRef,
} from '@pascal-app/core'

export type LevelWallRefs = { readonly cladding: string | null; readonly face: string | null }

/** The most common ref, the first seen winning a tie; null when there is none. */
function mostCommonRef(refs: Iterable<string | null>): string | null {
  const counts = new Map<string, number>()
  for (const ref of refs) if (ref) counts.set(ref, (counts.get(ref) ?? 0) + 1)
  let best: string | null = null
  let bestCount = 0
  for (const [ref, count] of counts) {
    if (count > bestCount) {
      best = ref
      bestCount = count
    }
  }
  return best
}

// Every roof and segment renderer reads these on each store change: one scan per
// level per nodes snapshot, shared by all of them.
const levelWallRefsCache = new WeakMap<object, Map<string, LevelWallRefs>>()

function levelWallRefs(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  levelId: string,
): LevelWallRefs {
  let byLevel = levelWallRefsCache.get(nodes)
  if (!byLevel) {
    byLevel = new Map()
    levelWallRefsCache.set(nodes, byLevel)
  }
  const cached = byLevel.get(levelId)
  if (cached) return cached
  const own = queryNodes<WallNode>(nodes as Record<AnyNodeId, AnyNode>, {
    type: 'wall',
    parentId: levelId,
  })
  const below = own.length
    ? null
    : findLevelBelowId(levelId, getAuthoredLevelElevations(nodes as Record<AnyNodeId, AnyNode>))
  const walls = own.length
    ? own
    : queryNodes<WallNode>(nodes as Record<AnyNodeId, AnyNode>, { type: 'wall', parentId: below })
  const refs = wallRefs(walls)
  byLevel.set(levelId, refs)
  return refs
}

export function wallRefs(walls: readonly WallNode[]): LevelWallRefs {
  return {
    cladding: mostCommonRef(walls.map((wall) => wallAssemblyFinishRef(wall))),
    face: mostCommonRef(
      walls.map((wall) => {
        // Face a is the front (+normal) side; an unresolved wall's exterior is face b.
        const exterior = wall.frontSide === 'exterior' && wall.backSide !== 'exterior' ? 'a' : 'b'
        const painted = wall.slots?.[exterior]
        return typeof painted === 'string' ? painted : wallAssemblyFinishRef(wall)
      }),
    ),
  }
}

/**
 * The cladding the walls under a roof declare through their ASSEMBLIES
 * (`wall.assembly.exterior.finish` → catalog ref), so the roof's gable band —
 * the triangle of wall above the plate that the roof kind builds — is skinned
 * like the walls it sits on instead of the bare drywall default. The walls are
 * the roof's level's, or for a roof on a level of its own (a building's roof
 * level), the storey's directly below. The most common ref among them wins;
 * null when none declares one.
 */
export function levelWallCladdingRef(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  roof: Pick<RoofNode, 'parentId'>,
): string | null {
  return roof.parentId ? levelWallRefs(nodes, roof.parentId).cladding : null
}

/**
 * What the walls under a roof show outside, for the heel band — the strip of
 * wall between their top plate and the eaves, which is wall, not trim: their
 * exterior face's paint, else the cladding their assembly declares
 * (`levelWallCladdingRef`'s walls). The most common wins; null when none has
 * either.
 */
export function levelWallFaceRef(
  nodes: Readonly<Record<string, AnyNode | undefined>>,
  roof: Pick<RoofNode, 'parentId'>,
): string | null {
  return roof.parentId ? levelWallRefs(nodes, roof.parentId).face : null
}
