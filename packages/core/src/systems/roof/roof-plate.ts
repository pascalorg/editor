import { resolveLevelId } from '../../lib/node-ancestry'
import { wallSupportForNodes } from '../../lib/opening-floor-datum'
import { roofFaceShapes } from '../../registry/roofs'
import { levelById } from '../../runtime/node-queries'
import type { AnyNode, LevelNode, RoofNode, RoofSegmentNode, WallNode } from '../../schema'
import { isNativeRoofSegment, isNativeWall } from '../../schema/element-base-kinds'
import { isRailingWall } from '../../schema/nodes/railing-wall'
import { getLevelElevations, getWallTopRange } from '../../services/storey'
import { wallOverlapsSlabFootprint } from '../slab/slab-support'
import { getWallArcData } from '../wall/wall-curve'
import { hasOwnShape } from '../wall/wall-top'
import { resolveRoomRoofFootprintOnLevel } from './roof-footprint'

/** The walls a roof stands on, and the one height they give it. */

export function resolveRoofWallTopElevation(
  targetLevelId: LevelNode['id'],
  wall: WallNode,
  nodes: Readonly<Record<string, AnyNode>>,
  elevations = getLevelElevations(nodes),
): number {
  const sourceLevelId = resolveLevelId(wall, nodes)
  const sourceLevelY = elevations.get(sourceLevelId)?.baseY ?? 0
  const targetLevelY = elevations.get(targetLevelId)?.baseY ?? 0
  const support = wallSupportForNodes(wall, nodes)
  const top = getWallTopRange(wall, sourceLevelId, nodes, support.elevation).high
  return sourceLevelY + top - targetLevelY
}

/** The walls among `wallIds` under any of these outlines, in their level's plan. */
function wallsUnder(
  outlines: readonly [number, number][][],
  nodes: Readonly<Record<string, AnyNode>>,
  wallIds: readonly string[],
): string[] {
  // The band test is curve- and thickness-aware and boundary-inclusive, so perimeter walls on the
  // footprint edge count.
  return wallIds.filter((id) => {
    const wall = nodes[id]
    return (
      isNativeWall(wall) && outlines.some((outline) => wallOverlapsSlabFootprint(wall, outline))
    )
  })
}

/**
 * The walls among `wallIds` a roof stands on: those under its segments' footprints and its faces'
 * outlines (`capabilities.roofs`), closed room or not (a room missing a wall, an L-shaped room whose
 * centre falls outside, or a redrawn enclosure all still hold the roof up); a cone's, its round
 * wall. Null for a roof with neither segments nor faces yet.
 */
function wallsUnderRoof(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  wallIds: readonly string[],
): string[] | null {
  const segments = roof.children
    .map((id) => nodes[id])
    .filter((node): node is RoofSegmentNode => isNativeRoofSegment(node))
  const faces = roofFaceShapes(roof, nodes).map((face) => face.outline)
  if (segments.length === 0 && faces.length === 0) return null
  const cos = Math.cos(roof.rotation)
  const sin = Math.sin(roof.rotation)
  const toLevel = (x: number, z: number): [number, number] => [
    roof.position[0] + x * cos + z * sin,
    roof.position[2] - x * sin + z * cos,
  ]
  const conicalSegments = segments.filter((segment) => segment.roofType === 'conical')
  if (conicalSegments.length)
    return wallIds.filter((id) => {
      const wall = nodes[id]
      if (!isNativeWall(wall)) return false
      const arc = getWallArcData(wall)
      if (!arc) return false
      return conicalSegments.some((segment) => {
        const [centerX, centerZ] = toLevel(segment.position[0], segment.position[2])
        return (
          Math.hypot(arc.center.x - centerX, arc.center.y - centerZ) <= 1e-4 &&
          Math.abs(arc.radius - segment.width / 2) <= 1e-4
        )
      })
    })
  const footprints = segments.map((segment) => {
    const c = Math.cos(segment.rotation)
    const s = Math.sin(segment.rotation)
    const halfW = segment.width / 2
    const halfD = segment.depth / 2
    const corners: Array<[number, number]> = [
      [-halfW, -halfD],
      [halfW, -halfD],
      [halfW, halfD],
      [-halfW, halfD],
    ]
    return corners.map(([x, z]) =>
      toLevel(segment.position[0] + x * c + z * s, segment.position[2] - x * s + z * c),
    )
  })
  footprints.push(...faces)
  return wallsUnder(footprints, nodes, wallIds)
}

const isAttachedTo = (wall: WallNode, roof: RoofNode) => wall.top?.target === roof.id

/** The walls of a level attached to the roof: their tops are its underside. */
export const attachedWalls = (
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): WallNode[] => {
  const level = nodes[levelId]
  if (level?.type !== 'level') return []
  return level.children
    .map((id) => nodes[id])
    .filter((wall): wall is WallNode => isNativeWall(wall) && isAttachedTo(wall, roof))
}

/** A wall with rooms on both sides; one on which nothing is known may well be outside. */
const isPartition = (wall: WallNode) =>
  wall.frontSide === 'interior' && wall.backSide === 'interior'

/**
 * The tallest top (m) of those of these walls that carry a roof, from `targetLevelId`'s floor;
 * undefined for none. The one height a roof is seated by, whether it is made from the walls, follows
 * them or stands on them. A partition carries one only where there is no other wall; a railing is a
 * guard round a deck or a porch, and carries none. The walls attached to `roof` hold it where it is.
 */
export function roofBearingTop(
  targetLevelId: string,
  wallIds: readonly string[],
  nodes: Readonly<Record<string, AnyNode>>,
  elevations: ReturnType<typeof getLevelElevations> = getLevelElevations(nodes),
  roof?: RoofNode,
): number | undefined {
  const all = wallIds.flatMap((id) => {
    const wall = nodes[id]
    return isNativeWall(wall) && !isRailingWall(wall) ? [wall] : []
  })
  // A top shaped under a roof fills up to it: it carries none.
  const walls = all.filter((wall) => !(hasOwnShape(wall) || (roof && isAttachedTo(wall, roof))))
  if (roof && !walls.length && all.some((wall) => isAttachedTo(wall, roof))) return roof.position[1]
  const outer = walls.filter((wall) => !isPartition(wall))
  let highest: number | undefined
  for (const wall of outer.length ? outer : walls) {
    const top = resolveRoofWallTopElevation(
      targetLevelId as LevelNode['id'],
      wall,
      nodes,
      elevations,
    )
    highest = highest === undefined ? top : Math.max(highest, top)
  }
  return highest
}

/**
 * The height (m) the walls of a storey give a roof with these outlines, over the storey's floor: only
 * the walls under it carry it, whatever stands elsewhere on the storey. Undefined where none does.
 */
export function roofPlateOver(
  levelId: string,
  outlines: readonly [number, number][][],
  nodes: Readonly<Record<string, AnyNode>>,
): number | undefined {
  const level = levelById(nodes, levelId)
  if (!level) return undefined
  return roofBearingTop(levelId, wallsUnder(outlines, nodes, level.children), nodes)
}

/**
 * The height (m) the walls of `levelIds` give a roof as it stands, over the floor of the level
 * holding it; undefined where none of them carries it. A roof with no parts yet has the room round
 * its origin, on the first of the levels with one.
 */
export function roofPlateOf(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  levelIds: readonly string[],
): number | undefined {
  const levels = levelIds.map((id) => levelById(nodes, id)).filter((node) => node !== undefined)
  const wallIds =
    wallsUnderRoof(
      roof,
      nodes,
      levels.flatMap((level) => level.children),
    ) ??
    levels
      .map((level) =>
        resolveRoomRoofFootprintOnLevel(level.id, nodes, [roof.position[0], roof.position[2]]),
      )
      .find((room) => room !== null)?.wallIds ??
    []
  return roofBearingTop(resolveLevelId(roof, nodes), wallIds, nodes, undefined, roof)
}

/**
 * The tallest top of `levelId`'s walls a roof stands on, from the floor of the level holding the
 * roof (m); null when it stands on none of them, or has neither segments nor faces to stand with.
 */
export function roofWallTop(
  roof: RoofNode,
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): number | null {
  const level = levelById(nodes, levelId)
  if (!level) return null
  const wallIds = wallsUnderRoof(roof, nodes, level.children)
  if (!wallIds) return null
  return roofBearingTop(resolveLevelId(roof, nodes), wallIds, nodes, undefined, roof) ?? null
}
