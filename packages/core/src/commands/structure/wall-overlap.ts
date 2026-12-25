import { enclosedWallIds } from '../../lib/exterior-wall-loops'
import type { AnyNode, AnyNodeId, WallNode } from '../../schema'
import { hasNativeTrait, isNativeWall } from '../../schema/element-base-kinds'
import { planDrawnJoins, survivingJoins } from '../../systems/wall/wall-authoring'
import {
  curvesShareLength,
  FACE_REACH,
  PARALLEL_SINE,
  wallsNear,
} from '../../systems/wall/wall-bodies'
import { asConnector } from '../../systems/wall/wall-connector'
import { isCurvedWall } from '../../systems/wall/wall-curve'
import { getWallFaceOffsets } from '../../systems/wall/wall-frame'
import { WALL_MIN_LENGTH, type WallTopologyChanges } from '../../systems/wall/wall-topology'
import type { StructureNodes } from './shared'

/**
 * Two walls run along each other when they are parallel and the body centre of
 * the thinner lies inside the thicker's body: the same line, or a wall
 * face-aligned inside a thicker one. Walls side by side, face to face, are
 * left alone. No edit may leave a wall in another one, and none removes it.
 */

type Nodes = Record<string, AnyNode>
type Vec = [number, number]

const dot = (a: Vec, b: Vec) => a[0] * b[0] + a[1] * b[1]
const sub = (a: Vec, b: Vec): Vec => [a[0] - b[0], a[1] - b[1]]

function straightFrame(wall: WallNode) {
  if (isCurvedWall(wall)) return null
  const delta = sub(wall.end, wall.start)
  const length = Math.hypot(delta[0], delta[1])
  if (length < WALL_MIN_LENGTH) return null
  const dir: Vec = [delta[0] / length, delta[1] / length]
  return { dir, normal: [-dir[1], dir[0]] as Vec, length }
}

/** The wall's body across `normal` (a unit vector square to it), from `origin`. */
function bodyAcross(wall: WallNode, wallNormal: Vec, normal: Vec, origin: Vec): [number, number] {
  const { a, b } = getWallFaceOffsets(wall)
  const line = dot(sub(wall.start, origin), normal)
  const sign = Math.sign(dot(wallNormal, normal)) || 1
  return [line + Math.min(a * sign, b * sign), line + Math.max(a * sign, b * sign)]
}

/** True when `other` runs along `wall`: parallel, the thinner body centred inside the thicker. */
function runsAlong(wall: WallNode, other: WallNode) {
  const own = straightFrame(wall)
  const theirs = straightFrame(other)
  if (!(own && theirs)) return false
  if (Math.abs(own.dir[0] * theirs.dir[1] - own.dir[1] * theirs.dir[0]) > PARALLEL_SINE) {
    return false
  }
  const ownBody = bodyAcross(wall, own.normal, theirs.normal, other.start)
  const theirBody = bodyAcross(other, theirs.normal, theirs.normal, other.start)
  const [thin, thick] =
    ownBody[1] - ownBody[0] <= theirBody[1] - theirBody[0]
      ? [ownBody, theirBody]
      : [theirBody, ownBody]
  const middle = (thin[0] + thin[1]) / 2
  return middle > thick[0] + FACE_REACH && middle < thick[1] - FACE_REACH
}

/** Whether `wall` runs beside `other`'s straight line for more than a sliver. */
function coversSome(wall: WallNode, other: WallNode) {
  const frame = straightFrame(other)
  if (!frame) return false
  const station = (point: Vec) => dot(sub(point, other.start), frame.dir)
  const ends = [station(wall.start), station(wall.end)]
  return (
    Math.min(frame.length, Math.max(...ends)) - Math.max(0, Math.min(...ends)) >= WALL_MIN_LENGTH
  )
}

/** Whether two walls run along each other for more than a sliver: one length of wall, twice. */
export const wallsDoubled = (wall: WallNode, other: WallNode): boolean =>
  wallsNear(wall, other) &&
  (isCurvedWall(wall) || isCurvedWall(other)
    ? curvesShareLength(wall, other, WALL_MIN_LENGTH)
    : runsAlong(wall, other) && coversSome(wall, other))

/**
 * Keep only the reciprocal incidences that survive an edit at their original ports. A jog is a new
 * segment, so its two ends are joined to those surviving rows.
 */
function finishWallJoins(
  before: StructureNodes,
  nodes: Nodes,
  level: string | null,
  bridges: readonly string[],
  participants: readonly (AnyNode | undefined)[],
) {
  const walls = participants.filter(
    (node): node is WallNode => hasNativeTrait(node, 'joins') && node.parentId === level,
  )
  const moved = new Set(walls.filter((w) => w !== before[w.id]).map((w) => w.id))
  const neighbours = survivingJoins(nodes, walls, moved)
  if (!level || !bridges.length) return
  const existing = neighbours
    .filter((wall) => !bridges.includes(wall.id))
    .map((wall) => nodes[wall.id] as WallNode)
  for (const id of bridges) {
    const wall = nodes[id]
    if (!hasNativeTrait(wall, 'joins')) continue
    const bridge = { ...wall, links: [] }
    for (const { id, data } of planDrawnJoins(existing, level, [], [bridge])) {
      nodes[id] = { ...nodes[id], ...data } as AnyNode
    }
    nodes[id] = bridge
    existing.push(bridge)
    for (const [i, w] of existing.entries()) existing[i] = nodes[w.id] as WallNode
  }
}

/**
 * The fields that make a wall's construction (its wall type): assembly,
 * thickness, finishes and trims. Position, support, paint regions, height and
 * justification stay with each wall.
 */
export const WALL_CONSTRUCTION_FIELDS = [
  'thickness',
  'wallType',
  'curtainWall',
  'railing',
  'assembly',
  'material',
  'materialPreset',
  'interiorMaterial',
  'interiorMaterialPreset',
  'exteriorMaterial',
  'exteriorMaterialPreset',
  'slots',
  'legacyFaceMaterials',
  'skirting',
  'crown',
  'chairRail',
  'finishScripts',
  'cap',
] as const satisfies ReadonlyArray<keyof WallNode>

/** `wall`'s construction as a patch for another wall (unset fields cleared). */
export function wallConstructionPatch(wall: WallNode): Partial<WallNode> {
  const patch: Record<string, unknown> = {}
  for (const field of WALL_CONSTRUCTION_FIELDS) patch[field] = structuredClone(wall[field])
  return patch as Partial<WallNode>
}

/** True when two walls are built the same (`WALL_CONSTRUCTION_FIELDS`). */
export function sameWallConstruction(a: WallNode, b: WallNode): boolean {
  return JSON.stringify(wallConstructionPatch(a)) === JSON.stringify(wallConstructionPatch(b))
}

/**
 * The jog walls a move bridges in (`bridgeIds`) copy the wall they continue —
 * often a partition, when an outside wall is pushed out past one. A jog left
 * on the outline of the storey, beside a moved wall that is on it too, is an
 * outside wall: it takes the moved wall's construction instead (`nodes` is
 * mutated).
 */
export function retypeOutlineBridges(
  nodes: Nodes,
  movedWallId: string,
  bridgeIds: readonly string[],
): void {
  const moved = nodes[movedWallId]
  if (!isNativeWall(moved) || bridgeIds.length === 0) return
  const walls = Object.values(nodes).filter(
    (node): node is WallNode =>
      isNativeWall(node) && node.parentId === moved.parentId && node.visible !== false,
  )
  const enclosed = enclosedWallIds(walls)
  if (enclosed.has(moved.id)) return
  const patch = wallConstructionPatch(moved)
  for (const id of bridgeIds) {
    const bridge = nodes[id]
    if (!isNativeWall(bridge) || enclosed.has(bridge.id)) continue
    nodes[id] = { ...bridge, ...patch } as AnyNode
  }
}

/**
 * `changes`, a planned edit of the walls of `levelId`, with every join it broke let go, each new jog
 * joined at both ends, and those on the outline built as the wall they go with (`jogs`, by moved
 * wall).
 */
export function finishWallEdit(
  nodes: Record<AnyNodeId, AnyNode>,
  changes: WallTopologyChanges,
  { levelId, jogs }: { levelId: string | null; jogs: ReadonlyMap<string, string> },
): WallTopologyChanges {
  const before = nodes as Nodes
  const after: Nodes = { ...before }
  for (const id of changes.delete) delete after[id]
  for (const { node, parentId } of changes.create)
    after[node.id] = { ...node, parentId: parentId ?? node.parentId } as AnyNode
  for (const { id, data } of changes.update)
    if (after[id]) after[id] = { ...after[id], ...data } as AnyNode
  for (const wall of new Set(jogs.values()))
    retypeOutlineBridges(
      after,
      wall,
      [...jogs].flatMap(([jog, of]) => (of === wall ? [jog] : [])),
    )
  finishWallJoins(before, after, levelId, [...jogs.keys()], Object.values(after))
  for (const id of jogs.keys()) {
    const jog = after[id]
    if (isNativeWall(jog)) after[id] = asConnector(jog)
  }
  return {
    create: Object.values(after)
      .filter((node) => !before[node.id])
      .map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
    update: Object.values(after)
      .filter((node) => before[node.id] && node !== before[node.id])
      .map((node) => ({ id: node.id as AnyNodeId, data: node as Partial<AnyNode> })),
    delete: changes.delete,
  }
}
