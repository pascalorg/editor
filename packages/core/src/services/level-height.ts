import { comparePlaces } from '../lib/level-footprints'
import type { CeilingNode, LevelNode, SlabNode, WallNode, ZoneNode } from '../schema'
import { isNativeSlab, isNativeWall } from '../schema/element-base-kinds'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { computeWallSlabSupport, pointInPolygon } from '../systems/slab/slab-support'
import { DEFAULT_WALL_HEIGHT } from '../systems/wall/wall-footprint'
// Cycle with ./storey (it imports DEFAULT_LEVEL_HEIGHT from here) is safe:
// both sides only reference the other inside function bodies.
import {
  builtCeilingHeight,
  CEILING_CLAMP_MARGIN,
  CEILING_DRAW_OFFSET,
  getCeilingClampBound,
  getStoredLevelHeight,
} from './storey'

export const DEFAULT_LEVEL_HEIGHT = 2.5

/** The top a person gave a room, or the room it stands in; none where it keeps its storey's. */
export function roomTop(room: ZoneNode, nodes: Readonly<Record<string, AnyNode>>) {
  const host = room.hostZoneId && nodes[room.hostZoneId]
  return room.top ?? (host && host.type === 'zone' ? host.top : undefined)
}

/** That top where it is one height all over, in level-local meters; none where it follows a surface. */
export function roomFlatTop(
  room: ZoneNode,
  nodes: Readonly<Record<string, AnyNode>>,
): number | undefined {
  const top = roomTop(room, nodes)
  if (!top || !('target' in top)) return top?.value
  const level = nodes[top.target]
  return level?.type === 'level' && level.id === room.parentId
    ? getStoredLevelHeight(level) + top.offset
    : undefined
}

/** The flat top the room under a ceiling was given: the ceiling is at it, whatever height it stores. */
export function ceilingRoomTop(
  ceiling: Partial<Pick<CeilingNode, 'boundary' | 'zoneId'>>,
  nodes: Readonly<Record<string, AnyNode>>,
): number | undefined {
  const room = ceiling.boundary === 'auto' && ceiling.zoneId ? nodes[ceiling.zoneId] : undefined
  return room?.type === 'zone' ? roomFlatTop(room, nodes) : undefined
}

/**
 * Effective ceiling height in level-local meters. An explicit stored
 * `height` is the one a person gave and stays as given; what is built never
 * goes into the floor above (see {@link builtCeilingHeight}). Absent height means the ceiling follows the level top —
 * the same bound its write-clamp uses: min(storey plane, lowest
 * covering-slab underside over its polygon) − CEILING_CLAMP_MARGIN (see
 * {@link getCeilingClampBound}). Falls back to the default plane minus
 * the same margin when the owning level is unresolvable. The ceiling of a room given a flat top
 * is at that top.
 */
export function resolveCeilingHeight(
  ceiling: Pick<CeilingNode, 'height' | 'parentId' | 'polygon'> &
    Partial<Pick<CeilingNode, 'boundary' | 'holes' | 'metadata' | 'zoneId'>>,
  nodes: Record<AnyNodeId, AnyNode>,
): number {
  const given = ceilingRoomTop(ceiling, nodes)
  if (given !== undefined) return given
  if (ceiling.height != null)
    return typeof ceiling.parentId === 'string'
      ? builtCeilingHeight(ceiling as CeilingNode & { height: number; parentId: string }, nodes)
      : ceiling.height
  const bound =
    typeof ceiling.parentId === 'string'
      ? getCeilingClampBound(ceiling.parentId, nodes, ceiling.polygon)
      : Number.POSITIVE_INFINITY
  return Number.isFinite(bound) ? bound : DEFAULT_LEVEL_HEIGHT - CEILING_CLAMP_MARGIN
}

export function deriveLegacyLevelHeight(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
): number {
  const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
  if (!level) return DEFAULT_LEVEL_HEIGHT

  const levelChildren = (level.children ?? [])
    .map((childId) => nodes[childId as keyof typeof nodes])
    .filter((child): child is AnyNode => child !== undefined)
  const slabs = levelChildren.filter((child): child is SlabNode => isNativeSlab(child))
  const walls = levelChildren.filter((child): child is WallNode => isNativeWall(child))

  let maxTop = 0

  for (const child of levelChildren) {
    if (child.type === 'ceiling') {
      // Absence here is the PRE-migration legacy schema default (2.5), not
      // follows-mode — this derivation runs before the level has a height
      // for a follows-mode bound to track.
      const height = (child as CeilingNode).height ?? DEFAULT_LEVEL_HEIGHT
      if (height > maxTop) maxTop = height
    } else if (isNativeWall(child)) {
      const wall = child as WallNode
      const electedElevation = computeWallSlabSupport(
        {
          start: wall.start,
          end: wall.end,
          curveOffset: wall.curveOffset,
          thickness: wall.thickness,
          justification: wall.justification,
        },
        slabs,
        walls,
        undefined,
        undefined,
        0,
        nodes,
      ).elevation
      // Likewise for walls: before levels stored a height, a wall without one
      // was drawn DEFAULT_WALL_HEIGHT up from the slab it stands on, and the
      // storey above was stacked on that top. Reading the absence as
      // plane-bound here would drop every storey above by the slab's height
      // and leave this level's walls standing through it.
      const top = Math.max(0, electedElevation) + (wall.height ?? DEFAULT_WALL_HEIGHT)
      if (top > maxTop) maxTop = top
    }
  }

  return maxTop > 0 ? maxTop : DEFAULT_LEVEL_HEIGHT
}

/**
 * The ceiling covering level-local point `[x, z]`, or `null` when none
 * sits over it. Points inside a ceiling's hole are treated as uncovered.
 * When ceilings overlap, the lowest one wins — that's the surface a duct
 * would actually hang from.
 */
export function getCeilingAt(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  x: number,
  z: number,
): CeilingNode | null {
  const level = nodes[levelId as LevelNode['id']] as LevelNode | undefined
  if (!level) return null

  const ceilings = level.children.flatMap((id) => {
    const child = nodes[id as keyof typeof nodes]
    return child?.type === 'ceiling' ? [child as CeilingNode] : []
  })
  return lowestCeiling(ceilings, nodes, x, z)
}

/** Whether a ceiling is over a place: within its outline and in none of its holes. */
export const ceilingReaches = ({ polygon, holes }: CeilingNode, x: number, z: number) =>
  polygon.length >= 3 &&
  pointInPolygon(x, z, polygon) &&
  !holes.some((hole) => hole.length >= 3 && pointInPolygon(x, z, hole))

/** Of these ceilings the lowest over a place; of two at one height, the first by where they lie. */
export function lowestCeiling(
  ceilings: readonly CeilingNode[],
  nodes: Record<AnyNodeId, AnyNode>,
  x: number,
  z: number,
): CeilingNode | null {
  let best: { ceiling: CeilingNode; height: number } | null = null
  for (const ceiling of ceilings) {
    if (!ceilingReaches(ceiling, x, z)) continue
    const height = resolveCeilingHeight(ceiling, nodes)
    if (
      !best ||
      height < best.height ||
      (height === best.height && comparePlaces(ceiling.polygon, best.ceiling.polygon) < 0)
    )
      best = { ceiling, height }
  }
  return best?.ceiling ?? null
}

/**
 * Underside elevation (meters above the level floor) of the ceiling
 * covering level-local point `[x, z]`, or `null` when no ceiling sits
 * over that point. See {@link getCeilingAt}.
 */
export function getCeilingHeightAt(
  levelId: string,
  nodes: Record<AnyNodeId, AnyNode>,
  x: number,
  z: number,
): number | null {
  const ceiling = getCeilingAt(levelId, nodes, x, z)
  return ceiling ? resolveCeilingHeight(ceiling, nodes) : null
}

/** Children of either datum keep plan coordinates in the storey frame, even when
 * the storey itself isn't in a partial snapshot. */
export function planDatum(parent: AnyNode | undefined) {
  if (parent?.type === 'level')
    return {
      levelId: parent.id,
      seat: (_nodes: Record<string, AnyNode>, floor: () => number) => floor(),
    }
  if (parent?.type === 'ceiling')
    return {
      levelId: parent.parentId,
      seat: (nodes: Record<string, AnyNode>, _floor: () => number, viewHeight?: () => number) =>
        viewHeight && parent.height === undefined
          ? viewHeight()
          : resolveCeilingHeight(parent, nodes) - (viewHeight ? 0 : CEILING_DRAW_OFFSET),
    }
}
