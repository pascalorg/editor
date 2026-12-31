import { GROUND_SUPPORT_ID } from '../../hooks/spatial-grid/support-host-id'
import { finishSteps } from '../../ingress/steps'
import { getDoorOpeningSize } from '../../lib/door-opening'
import { withFoundationConstruction } from '../../lib/foundation-wall'
import { openingHostFacing } from '../../lib/opening-casing'
import { wallSupportForNodes } from '../../lib/opening-floor-datum'
import { detectOpenWallEnds, type OpenWallEnd, wallEndJoinCandidate } from '../../lib/room-graph'
import { terrainSupportLift } from '../../lib/terrain-support'
import { isRoomBoundary } from '../../registry/room-boundaries'
import { indexNodeRecordSteps, queryNodes, queryWalls } from '../../runtime/node-queries'
import { editRecord, nodeRecordVersion, recordBase, recordEdits } from '../../runtime/record-edits'
import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  getScaledDimensions,
  type ItemNode,
  SeparatorNode,
  type WallNode,
  WallNode as WallSchema,
  type WindowNode,
  type ZoneNode,
} from '../../schema'
import { generateId } from '../../schema/base'
import { hasNativeTrait, isNativeDoor, isNativeWindow } from '../../schema/element-base-kinds'
import { sceneRoles } from '../../schema/types'
import { mayJoin } from '../../services/joins'
import { getWallTop, getWallTopLine } from '../../services/storey'
import { areSemanticValuesEqual } from '../../utils/semantic-equal'
import { levelWalls, planDrawnJoins, survivingJoins } from './wall-authoring'
import {
  getWallArcData,
  getWallChordFractionAt,
  getWallCurveFrameAt,
  getWallCurveLength,
  isCurvedWall,
} from './wall-curve'
import { getWallFaceOffsets } from './wall-frame'
import { WallJoinError } from './wall-joins'
import type { WallPlanPoint } from './wall-move'
import { type WallTopFields, wallTopPiece, wallTopShape } from './wall-top'
import { wallTrimPiece } from './wall-trim'

export const WALL_MIN_LENGTH = 0.01
const WALL_SPLIT_ENDPOINT_EPSILON = 0.02
const WALL_INTERSECTION_EPSILON = 1e-6
const WALL_JOIN_ANGLE_TOLERANCE = (5 * Math.PI) / 180
const WALL_JOIN_CORNER_STEP = Math.PI / 4
const WALL_JOIN_CORNER_MOVE_FLOOR = 0.15
const WALL_JOIN_CORNER_LENGTH_RATIO = 0.03

export type WallTopologyChanges = {
  create: Array<{ node: AnyNode; parentId?: AnyNodeId }>
  update: Array<{ id: AnyNodeId; data: Partial<AnyNode> }>
  delete: AnyNodeId[]
  /** The further pieces of walls an end divided, by piece: the wall itself is the first one. */
  divided?: ReadonlyMap<string, AnyNodeId>
}

export type WallInsertionPlan = {
  changes: WallTopologyChanges
  insertedWalls: WallNode[]
  terminalWallId: WallNode['id']
  resolvedStart: WallPlanPoint
  resolvedEnd: WallPlanPoint
}

export type WallTopologyRejection = {
  ok: false
  reason: 'covered-existing-wall' | 'segment-too-short'
}

export type WallInsertionResult = { ok: true; plan: WallInsertionPlan } | WallTopologyRejection

export type WallPointSplitPlan = {
  changes: WallTopologyChanges
  point: WallPlanPoint
}

export type WallPointSplitResult =
  | { ok: true; plan: WallPointSplitPlan }
  | { ok: false; reason: 'no-host' }

export type WallJoinResult =
  | { ok: true; plan: WallInsertionPlan }
  | {
      ok: false
      reason:
        | WallTopologyRejection['reason']
        | 'stale-end'
        | 'joins-apart'
        | 'no-target'
        | 'attachment-outside-wall'
        | 'attachment-straddles-junction'
        | 'turns-joined-wall'
    }

type WallSegmentIntersection = {
  wallId: WallNode['id']
  point: WallPlanPoint
  draftT: number
  wallT: number
}

/**
 * A wall that something ends on is divided, not replaced: its first piece stays the wall it was,
 * so whoever holds it (a selection, a room, another person) still does. `splits` were made with
 * `ownFirst`.
 */
function keepDivided<T extends { changes: WallTopologyChanges }>(
  nodes: Readonly<Record<string, AnyNode>>,
  splits: ReadonlyArray<readonly [string, { create: readonly WallNode[] }]>,
  plan: T,
): T {
  if (!splits.length) return plan
  const { changes } = plan
  const hosts = new Set(splits.map(([id]) => id))
  const updates = new Map(changes.update.map((entry) => [entry.id as string, entry.data]))
  for (const { node } of changes.create) {
    if (!hosts.has(node.id)) continue
    const before = nodes[node.id] as Record<string, unknown>
    const piece = { ...node, ...updates.get(node.id) } as Record<string, unknown>
    updates.set(
      node.id,
      Object.fromEntries(
        [...new Set([...Object.keys(before), ...Object.keys(piece)])]
          .filter((key) => key !== 'parentId' && !areSemanticValuesEqual(before[key], piece[key]))
          .map((key) => [key, piece[key]]),
      ) as Partial<AnyNode>,
    )
  }
  return {
    ...plan,
    changes: {
      create: changes.create.filter(({ node }) => !hosts.has(node.id)),
      update: [...updates].map(([id, data]) => ({ id: id as AnyNodeId, data })),
      delete: changes.delete.filter((id) => !hosts.has(id)),
      divided: new Map(
        splits.flatMap(([id, { create }]) =>
          create.slice(1).map((piece) => [piece.id as string, id as AnyNodeId] as const),
        ),
      ),
    },
  }
}

/** Ids for a wall's pieces when the first one stays the wall. */
const ownFirst = (id: string, mintId?: () => string) => {
  let index = 0
  return () => (index++ === 0 ? id : (mintId?.() ?? generateId('wall')))
}

function distanceSquared(a: WallPlanPoint, b: WallPlanPoint) {
  const dx = a[0] - b[0]
  const dz = a[1] - b[1]
  return dx * dx + dz * dz
}

function isSegmentLongEnough(start: WallPlanPoint, end: WallPlanPoint) {
  return distanceSquared(start, end) >= WALL_MIN_LENGTH * WALL_MIN_LENGTH
}

/** Where straight walls run along `start→end`, as sorted parameter intervals of it. */
function collinearWallIntervals(
  start: WallPlanPoint,
  end: WallPlanPoint,
  walls: WallNode[],
): { intervals: Array<[number, number]>; length: number } | null {
  const dx = end[0] - start[0]
  const dz = end[1] - start[1]
  const lengthSquared = dx * dx + dz * dz
  if (lengthSquared <= WALL_INTERSECTION_EPSILON * WALL_INTERSECTION_EPSILON) return null

  const length = Math.sqrt(lengthSquared)
  const intervals: Array<[number, number]> = []
  for (const wall of walls) {
    if (Math.abs(wall.curveOffset ?? 0) > WALL_INTERSECTION_EPSILON) continue
    const startDistance =
      Math.abs((wall.start[0] - start[0]) * dz - (wall.start[1] - start[1]) * dx) / length
    const endDistance =
      Math.abs((wall.end[0] - start[0]) * dz - (wall.end[1] - start[1]) * dx) / length
    if (startDistance > WALL_INTERSECTION_EPSILON || endDistance > WALL_INTERSECTION_EPSILON) {
      continue
    }

    const wallStartT =
      ((wall.start[0] - start[0]) * dx + (wall.start[1] - start[1]) * dz) / lengthSquared
    const wallEndT = ((wall.end[0] - start[0]) * dx + (wall.end[1] - start[1]) * dz) / lengthSquared
    const intervalStart = Math.max(0, Math.min(wallStartT, wallEndT))
    const intervalEnd = Math.min(1, Math.max(wallStartT, wallEndT))
    if (intervalEnd >= intervalStart) intervals.push([intervalStart, intervalEnd])
  }
  intervals.sort((left, right) => left[0] - right[0])
  return { intervals, length }
}

export function wallSegmentsCoverSegment(
  start: WallPlanPoint,
  end: WallPlanPoint,
  walls: WallNode[],
): boolean {
  const collinear = collinearWallIntervals(start, end, walls)
  if (!collinear) return false
  const parameterTolerance = WALL_INTERSECTION_EPSILON / collinear.length
  let coveredUntil = 0
  for (const [intervalStart, intervalEnd] of collinear.intervals) {
    if (intervalStart > coveredUntil + parameterTolerance) return false
    coveredUntil = Math.max(coveredUntil, intervalEnd)
    if (coveredUntil >= 1 - parameterTolerance) return true
  }
  return false
}

/**
 * The parts of `start→end` that no straight wall already runs along, in order.
 * A side drawn along an existing wall and past its end yields the overhang
 * only, so the existing wall is reused instead of doubled. Gaps too short to
 * be a wall are treated as covered.
 */
export function uncoveredWallSegments(
  start: WallPlanPoint,
  end: WallPlanPoint,
  walls: WallNode[],
): Array<[WallPlanPoint, WallPlanPoint]> {
  const collinear = collinearWallIntervals(start, end, walls)
  if (!collinear) return []
  const minimumGap = WALL_MIN_LENGTH / collinear.length
  const at = (t: number): WallPlanPoint => [
    start[0] + (end[0] - start[0]) * t,
    start[1] + (end[1] - start[1]) * t,
  ]
  const segments: Array<[WallPlanPoint, WallPlanPoint]> = []
  let coveredUntil = 0
  for (const [intervalStart, intervalEnd] of collinear.intervals) {
    if (intervalStart > coveredUntil + minimumGap)
      segments.push([at(coveredUntil), at(intervalStart)])
    coveredUntil = Math.max(coveredUntil, intervalEnd)
  }
  if (coveredUntil < 1 - minimumGap) segments.push([at(coveredUntil), end])
  return segments
}

function projectPointOntoWallCenterline(
  point: WallPlanPoint,
  wall: WallNode,
): { point: WallPlanPoint; wallT: number } | null {
  if (isCurvedWall(wall)) {
    const arc = getWallArcData(wall)
    if (!arc) return null
    const pointAngle = Math.atan2(point[1] - arc.center.y, point[0] - arc.center.x)
    let directedAngle = (pointAngle - arc.startAngle) * arc.direction
    while (directedAngle < 0) directedAngle += Math.PI * 2
    const wallT = directedAngle / Math.abs(arc.delta)
    if (wallT <= 0 || wallT >= 1) return null
    return { point: wallPointAt(wall, wallT), wallT }
  }

  const dx = wall.end[0] - wall.start[0]
  const dz = wall.end[1] - wall.start[1]
  const lengthSquared = dx * dx + dz * dz
  if (lengthSquared < 1e-9) return null
  const wallT = ((point[0] - wall.start[0]) * dx + (point[1] - wall.start[1]) * dz) / lengthSquared
  if (wallT <= 0 || wallT >= 1) return null
  return {
    point: [wall.start[0] + dx * wallT, wall.start[1] + dz * wallT],
    wallT,
  }
}

/**
 * How near `end` of `host` a join on `host` counts as that end: the split
 * epsilon, or as far as the bodies of the other walls meeting there reach, so a
 * join inside a corner block takes the corner rather than splitting off a stub
 * of `host` buried in it.
 */
function cornerBlockReach(
  end: WallPlanPoint,
  host: WallNode,
  walls: WallNode[],
  ignoreWallIds: ReadonlySet<string>,
) {
  let reach = WALL_SPLIT_ENDPOINT_EPSILON
  for (const other of walls) {
    if (other.id === host.id || ignoreWallIds.has(other.id)) continue
    if (distanceSquared(other.start, end) > 1e-12 && distanceSquared(other.end, end) > 1e-12) {
      continue
    }
    const { a, b } = getWallFaceOffsets(other)
    reach = Math.max(reach, a, -b)
  }
  return reach
}

function nearestWallProjection(
  point: WallPlanPoint,
  walls: WallNode[],
  radius: number,
  ignoreWallIds: ReadonlySet<string> = new Set(),
) {
  let best: { wall: WallNode | null; point: WallPlanPoint; wallT: number } | null = null
  let bestDistance = Number.POSITIVE_INFINITY
  const px = point[0]
  const pz = point[1]
  for (let i = 0; i < walls.length; i++) {
    const wall = walls[i]!
    if (ignoreWallIds.has(wall.id)) continue
    const curvePad = Math.abs(wall.curveOffset ?? 0) + radius + 1e-9
    const minX = (wall.start[0] < wall.end[0] ? wall.start[0] : wall.end[0]) - curvePad
    if (px < minX) continue
    const maxX = (wall.start[0] > wall.end[0] ? wall.start[0] : wall.end[0]) + curvePad
    if (px > maxX) continue
    const minZ = (wall.start[1] < wall.end[1] ? wall.start[1] : wall.end[1]) - curvePad
    if (pz < minZ) continue
    const maxZ = (wall.start[1] > wall.end[1] ? wall.start[1] : wall.end[1]) + curvePad
    if (pz > maxZ) continue
    const projection = projectPointOntoWallCenterline(point, wall)
    if (!projection) continue
    const candidateDistance = distanceSquared(point, projection.point)
    if (candidateDistance > radius * radius || candidateDistance >= bestDistance) continue
    const corner = ([wall.start, wall.end] as WallPlanPoint[]).find((candidate) => {
      const reach = cornerBlockReach(candidate, wall, walls, ignoreWallIds)
      return distanceSquared(projection.point, candidate) <= reach * reach
    })
    best = corner
      ? { wall: null, point: [corner[0], corner[1]], wallT: projection.wallT }
      : { wall, ...projection }
    bestDistance = candidateDistance
  }
  return best
}

/** The walls a wall put there by hand may join. */
const joinableWalls = (walls: WallNode[], nodes: Record<AnyNodeId, AnyNode>) =>
  walls.filter((part) => mayJoin({}, { part }, { nodes }))

export function planWallSplitAtPoint(
  nodes: Record<AnyNodeId, AnyNode>,
  args: {
    levelId: AnyNodeId | null
    point: WallPlanPoint
    radius: number
    ignoreWallIds?: readonly string[]
    mintId?: () => string
    /** The divided wall stays as its own first piece. */
    keepDivided?: boolean
    /** Joined by hand: only to what can be seen. */
    byHand?: boolean
  },
): WallPointSplitResult {
  if (!args.levelId) return { ok: false, reason: 'no-host' }
  const walls = levelWalls(nodes, args.levelId)
  const projection = nearestWallProjection(
    args.point,
    args.byHand ? joinableWalls(walls, nodes) : walls,
    args.radius,
    new Set(args.ignoreWallIds ?? []),
  )
  if (!projection) return { ok: false, reason: 'no-host' }
  if (!projection.wall) {
    return {
      ok: true,
      plan: { point: projection.point, changes: { create: [], update: [], delete: [] } },
    }
  }

  const split = splitWall(
    projection.wall,
    [projection.wallT],
    nodes,
    args.keepDivided ? ownFirst(projection.wall.id, args.mintId) : args.mintId,
  )
  if (!split) {
    return {
      ok: true,
      plan: { point: projection.point, changes: { create: [], update: [], delete: [] } },
    }
  }
  const splits = [[projection.wall.id, split]] as const
  const plan = {
    point: projection.point,
    changes: {
      create: split.create.map((node) => ({ node, parentId: args.levelId ?? undefined })),
      update: [...split.update, ...planDrawnJoins(walls, args.levelId, [...splits], [])],
      delete: [projection.wall.id as AnyNodeId],
    },
  }
  return { ok: true, plan: args.keepDivided ? keepDivided(nodes, splits, plan) : plan }
}

function straightSegmentIntersection(
  start: WallPlanPoint,
  end: WallPlanPoint,
  wall: WallNode,
): WallSegmentIntersection | null {
  const rx = end[0] - start[0]
  const rz = end[1] - start[1]
  const sx = wall.end[0] - wall.start[0]
  const sz = wall.end[1] - wall.start[1]
  const denominator = rx * sz - rz * sx
  if (Math.abs(denominator) < 1e-9) return null

  const offsetX = wall.start[0] - start[0]
  const offsetZ = wall.start[1] - start[1]
  const draftT = (offsetX * sz - offsetZ * sx) / denominator
  const wallT = (offsetX * rz - offsetZ * rx) / denominator
  if (draftT <= 0 || draftT >= 1 || wallT < 0 || wallT > 1) return null

  return {
    wallId: wall.id,
    point: [start[0] + draftT * rx, start[1] + draftT * rz],
    draftT,
    wallT,
  }
}

function curvedSegmentIntersections(
  start: WallPlanPoint,
  end: WallPlanPoint,
  wall: WallNode,
): WallSegmentIntersection[] {
  const arc = getWallArcData(wall)
  if (!arc) return []

  const dx = end[0] - start[0]
  const dz = end[1] - start[1]
  const offsetX = start[0] - arc.center.x
  const offsetZ = start[1] - arc.center.y
  const a = dx * dx + dz * dz
  if (a < 1e-12) return []

  const b = 2 * (offsetX * dx + offsetZ * dz)
  const c = offsetX * offsetX + offsetZ * offsetZ - arc.radius * arc.radius
  const discriminant = b * b - 4 * a * c
  if (discriminant < -1e-9) return []

  const root = Math.sqrt(Math.max(0, discriminant))
  const results: WallSegmentIntersection[] = []
  for (const rawDraftT of [(-b - root) / (2 * a), (-b + root) / (2 * a)]) {
    if (rawDraftT < -1e-9 || rawDraftT > 1 + 1e-9) continue
    const point: WallPlanPoint = [start[0] + rawDraftT * dx, start[1] + rawDraftT * dz]
    const angle = Math.atan2(point[1] - arc.center.y, point[0] - arc.center.x)
    let directedAngle = (angle - arc.startAngle) * arc.direction
    while (directedAngle < 0) directedAngle += Math.PI * 2
    const rawWallT = directedAngle / Math.abs(arc.delta)
    if (rawWallT < -1e-9 || rawWallT > 1 + 1e-9) continue
    if (results.some((candidate) => distanceSquared(candidate.point, point) < 1e-12)) continue
    results.push({
      wallId: wall.id,
      point,
      draftT: Math.max(0, Math.min(1, rawDraftT)),
      wallT: Math.max(0, Math.min(1, rawWallT)),
    })
  }
  return results
}

function joinCrossingAtNearbyWallEndpoint(
  crossing: WallSegmentIntersection,
  walls: WallNode[],
): WallSegmentIntersection {
  const wall = walls.find((candidate) => candidate.id === crossing.wallId)
  if (!wall) return crossing
  const endpointIndex = ([wall.start, wall.end] as WallPlanPoint[]).findIndex(
    (endpoint) =>
      distanceSquared(crossing.point, endpoint) <=
      WALL_SPLIT_ENDPOINT_EPSILON * WALL_SPLIT_ENDPOINT_EPSILON,
  )
  if (endpointIndex < 0) return crossing
  const endpoint = endpointIndex === 0 ? wall.start : wall.end
  return { ...crossing, point: [endpoint[0], endpoint[1]], wallT: endpointIndex }
}

function wallLength(wall: WallNode) {
  return isCurvedWall(wall)
    ? getWallCurveLength(wall)
    : Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1])
}

function wallPointAt(wall: WallNode, wallT: number): WallPlanPoint {
  if (wallT <= WALL_INTERSECTION_EPSILON) return wall.start
  if (wallT >= 1 - WALL_INTERSECTION_EPSILON) return wall.end
  const frame = getWallCurveFrameAt(wall, wallT)
  return [frame.point.x, frame.point.y]
}

function segmentCurveOffset(wall: WallNode, startT: number, endT: number) {
  const arc = getWallArcData(wall)
  if (!arc) return wall.curveOffset
  const angle = Math.abs(arc.delta) * (endT - startT)
  return arc.direction * arc.radius * (1 - Math.cos(angle / 2))
}

// Surface-bound accessories and devices are siblings of their wall. Their
// local station belongs to the binding, not to the cached level-space pose.
function attachmentHost(node: AnyNode) {
  return (
    ('surfaceBinding' in node ? node.surfaceBinding?.target : undefined) ??
    ('wallId' in node ? node.wallId : undefined)
  )
}

/** Where a door, window or wall item sits along its wall: metres from the wall start. */
export function wallAttachmentSpan(
  node: AnyNode,
): { min: number; max: number; center: number } | null {
  if ('surfaceBinding' in node && node.surfaceBinding) {
    const { u, wallYaw = 0 } = node.surfaceBinding
    // A device without a declared envelope has a point support. Catalog
    // geometry can have its long dimension along either local axis.
    const [width, , depth] = sceneRoles.item.node(node)
      ? getScaledDimensions(node)
      : ([0, 0, 0] as const)
    const half = (Math.abs(width * Math.cos(wallYaw)) + Math.abs(depth * Math.sin(wallYaw))) / 2
    return { min: u - half, max: u + half, center: u }
  }
  if (isNativeDoor(node)) {
    const door = node as DoorNode
    const size = getDoorOpeningSize(door)
    const center = door.position[0] - size.leafOffsetX * openingHostFacing(door)
    return {
      min: center - size.width / 2,
      max: center + size.width / 2,
      center,
    }
  }
  if (isNativeWindow(node)) {
    const window = node as WindowNode
    return {
      min: window.position[0] - window.width / 2,
      max: window.position[0] + window.width / 2,
      center: window.position[0],
    }
  }
  if (node.type === 'item') {
    const item = node as ItemNode
    if (item.asset?.attachTo !== 'wall' && item.asset?.attachTo !== 'wall-side') return null
    const [width] = getScaledDimensions(item)
    return {
      min: item.position[0] - width / 2,
      max: item.position[0] + width / 2,
      center: item.position[0],
    }
  }
  return null
}

const wallIdAttachmentsMemo = new WeakMap<
  object,
  { version: number; byWallId: Map<string, AnyNode[]> }
>()

function baseWallIdAttachmentsIndex(
  nodes: Record<AnyNodeId, AnyNode>,
): Map<string, AnyNode[]> | null {
  const version = nodeRecordVersion(nodes)
  if (version === undefined) return null
  let entry = wallIdAttachmentsMemo.get(nodes)
  if (!entry || entry.version !== version) {
    const byWallId = new Map<string, AnyNode[]>()
    for (const node of queryNodes(nodes, {})) {
      const hostId = attachmentHost(node)
      if (hostId) {
        const list = byWallId.get(hostId)
        if (list) list.push(node)
        else byWallId.set(hostId, [node])
      }
    }
    entry = { version, byWallId }
    wallIdAttachmentsMemo.set(nodes, entry)
  }
  return entry.byWallId
}

function wallAttachments(wall: WallNode, nodes: Record<AnyNodeId, AnyNode>) {
  const ids = new Set<AnyNodeId>((wall.children ?? []) as AnyNodeId[])
  for (const node of queryNodes(nodes, { parentId: wall.id })) {
    ids.add(node.id)
  }
  let root: object = nodes
  while (recordBase(root)) root = recordBase(root)!
  const rootIndex = baseWallIdAttachmentsIndex(root as Record<AnyNodeId, AnyNode>)
  if (rootIndex) {
    const edits = root === nodes ? undefined : recordEdits(nodes, root)
    for (const node of rootIndex.get(wall.id) ?? []) {
      if (edits?.has(node.id)) {
        const edited = edits.get(node.id) as AnyNode | undefined
        if (edited && (edited.parentId === wall.id || attachmentHost(edited) === wall.id)) {
          ids.add(edited.id)
        }
      } else {
        ids.add(node.id)
      }
    }
    if (edits) {
      for (const value of edits.values()) {
        const edited = value as AnyNode | undefined
        if (edited && (edited.parentId === wall.id || attachmentHost(edited) === wall.id)) {
          ids.add(edited.id)
        }
      }
    }
  } else {
    for (const node of queryNodes(nodes, {})) {
      if (attachmentHost(node) === wall.id) {
        ids.add(node.id)
      }
    }
  }
  const result: AnyNode[] = []
  for (const id of ids) {
    const node = nodes[id]
    if (node) result.push(node)
  }
  return result
}

function remapAttachment(
  node: AnyNode,
  wall: WallNode,
  nextLocalX: number,
  source: WallNode,
  nodes: Record<AnyNodeId, AnyNode>,
  after: Record<AnyNodeId, AnyNode>,
): Partial<AnyNode> | null {
  const nextLength = wallLength(wall)
  if ('surfaceBinding' in node && node.surfaceBinding) {
    // Splitting over a step can elect a different supporting slab for each
    // piece. v is measured above the host base, not the level datum.
    const lift =
      wallSupportForNodes(source, nodes).elevation - wallSupportForNodes(wall, after).elevation
    const { u: from, v, target } = node.surfaceBinding
    const u = Math.max(0, Math.min(nextLength, nextLocalX))
    const [x, y, z] = 'position' in node ? node.position : []
    return {
      surfaceBinding: { ...node.surfaceBinding, target: wall.id, u, v: v + lift },
      ...('wallId' in node && node.wallId ? { wallId: wall.id } : {}),
      ...(node.parentId === target
        ? {
            parentId: wall.id,
            ...(x !== undefined && { position: [x + u - from, y! + lift, z] }),
          }
        : {}),
    } as Partial<AnyNode>
  }
  if (!(hasNativeTrait(node, 'wallCut') || node.type === 'item')) return null
  // A cut may graze a jamb by the rounding of either: the opening still ends within its piece.
  const span = wallAttachmentSpan(node)
  const [left, right] = span ? [node.position[0] - span.min, span.max - node.position[0]] : [0, 0]
  const clampedX = Math.min(
    Math.max(0, nextLength - Math.max(0, right)),
    Math.max(0, left, nextLocalX),
  )
  return {
    parentId: wall.id,
    wallId: wall.id,
    position: [clampedX, node.position[1], node.position[2]],
    ...(node.type === 'item' ? { wallT: nextLength > 1e-6 ? clampedX / nextLength : 0 } : {}),
  } as Partial<AnyNode>
}

/**
 * The height and end offset of the piece of a sloped wall between curve parameters `startT` and
 * `endT`, so the pieces' tops continue the original line. The first piece keeps the wall's own
 * height (a storey-bound start stays storey-bound); later ones start at the top where they begin. The
 * pieces of a shaped top keep their part of the shape.
 */
function pieceTop(
  wall: WallNode,
  nodes: Record<AnyNodeId, AnyNode>,
  startT: number,
  endT: number,
): WallTopFields {
  if (!(wall.endHeightOffset || wall.topProfile)) return {}
  const base = wallSupportForNodes(wall, nodes).elevation
  const length = getWallCurveLength(wall)
  const chordAt = (t: number) => getWallChordFractionAt(wall, t * length)
  if (wall.topProfile) {
    const line = getWallTopLine(wall, wall.parentId ?? '', nodes, base)
    return wallTopShape(wallTopPiece(line, chordAt(startT), chordAt(endT)))
  }
  const topAt = (t: number) => getWallTop(wall, wall.parentId ?? '', nodes, base, chordAt(t))
  const startTop = topAt(startT)
  return {
    height: startT === 0 ? wall.height : startTop - base,
    endHeightOffset: topAt(endT) - startTop,
  }
}

export function splitWall(
  wall: WallNode,
  splitParameters: number[],
  nodes: Record<AnyNodeId, AnyNode>,
  mintId?: () => string,
): { create: WallNode[]; update: WallTopologyChanges['update'] } | null {
  // A curved piece has a different chord frame. Never copy local bounded trim onto it.
  if (
    isCurvedWall(wall) &&
    (['skirting', 'crown', 'chairRail'] as const).some((kind) => wall[kind]?.spans !== undefined)
  )
    return null
  const parameters = [
    0,
    ...splitParameters
      .filter((wallT) => wallT > WALL_INTERSECTION_EPSILON && wallT < 1 - WALL_INTERSECTION_EPSILON)
      .sort((left, right) => left - right),
    1,
  ]
  const { id: _id, parentId: _parentId, children: _children, ...properties } = wall
  const rawSegments = parameters.slice(0, -1).map((startT, index) => {
    const endT = parameters[index + 1]!
    return {
      ...properties,
      links: [],
      connector: undefined,
      id: mintId?.(),
      start: startT === 0 ? wall.start : wallPointAt(wall, startT),
      end: endT === 1 ? wall.end : wallPointAt(wall, endT),
      curveOffset: segmentCurveOffset(wall, startT, endT),
      ...pieceTop(wall, nodes, startT, endT),
      ...wallTrimPiece(wall, startT * wallLength(wall), endT * wallLength(wall)),
      children: [] as AnyNodeId[],
    }
  })
  const originalElevation =
    wall.supportSlabId === GROUND_SUPPORT_ID && wall.parentId
      ? (terrainSupportLift(nodes, wall.parentId, wall.start[0], wall.start[1]) ?? 0) +
        (wall.supportOffset ?? 0)
      : null
  const segments = rawSegments.map((segment) => {
    if (originalElevation === null || !wall.parentId) return segment
    const terrainElevation =
      terrainSupportLift(nodes, wall.parentId, segment.start[0], segment.start[1]) ?? 0
    const supportOffset = originalElevation - terrainElevation
    return {
      ...segment,
      supportOffset: Math.abs(supportOffset) > 1e-6 ? supportOffset : undefined,
    }
  })

  const totalLength = wallLength(wall)
  const parsedSegments = segments.map((segment) => WallSchema.parse(segment))
  const placedSegments = parsedSegments.map((segment) => ({ ...segment, parentId: wall.parentId }))
  let after: Record<AnyNodeId, AnyNode> | undefined
  const segmentChildren = parsedSegments.map(() => [] as WallNode['children'])
  const updates: WallTopologyChanges['update'] = []
  for (const attachment of wallAttachments(wall, nodes)) {
    const span = wallAttachmentSpan(attachment)
    if (!span) return null
    const segmentIndex = parameters.slice(0, -1).findIndex((startT, index) => {
      const endT = parameters[index + 1]!
      // Test new seams. A bound cabinet can already overhang an outside end
      // slightly; don't invalidate a cut on the other side of it.
      const mounted = 'surfaceBinding' in attachment && attachment.surfaceBinding
      const min = mounted && startT === 0 ? span.center : span.min
      const max = mounted && endT === 1 ? span.center : span.max
      return min >= totalLength * startT - 1e-4 && max <= totalLength * endT + 1e-4
    })
    if (segmentIndex < 0) return null
    const segment = placedSegments[segmentIndex]!
    if (!after && 'surfaceBinding' in attachment && attachment.surfaceBinding) {
      after = editRecord(nodes) as Record<AnyNodeId, AnyNode>
      delete after[wall.id]
      for (const placed of placedSegments) after[placed.id] = placed
    }
    const update = remapAttachment(
      attachment,
      segment,
      ('position' in attachment && !('surfaceBinding' in attachment && attachment.surfaceBinding)
        ? attachment.position[0]
        : span.center) -
        totalLength * parameters[segmentIndex]!,
      wall,
      nodes,
      after ?? nodes,
    )
    if (!update) return null
    if (update.parentId === segment.id)
      segmentChildren[segmentIndex]!.push(attachment.id as WallNode['children'][number])
    updates.push({ id: attachment.id, data: update })
  }

  return {
    create: parsedSegments.map((segment, index) => ({
      ...segment,
      children: segmentChildren[index]!,
    })),
    update: updates,
  }
}

export function planWallInsertion(
  nodes: Record<AnyNodeId, AnyNode>,
  args: {
    levelId: AnyNodeId
    start: WallPlanPoint
    end: WallPlanPoint
    joinRadius: number
    wallDefaults?: Partial<WallNode>
    mintId?: () => string
    /** A divided wall stays as its own first piece. */
    keepDivided?: boolean
    rejoin?: { wall: WallNode; end: 'start' | 'end' }
    /** Joined by hand: only to what can be seen. */
    byHand?: boolean
  },
): WallInsertionResult {
  const walls = levelWalls(nodes, args.levelId)
  const joinable = args.byHand ? joinableWalls(walls, nodes) : walls
  const endProjection =
    args.rejoin?.end === 'start' ? null : nearestWallProjection(args.end, joinable, args.joinRadius)
  const startProjection =
    args.rejoin?.end === 'end' ? null : nearestWallProjection(args.start, joinable, args.joinRadius)
  const resolvedStart = startProjection?.point ?? args.start
  const resolvedEnd = endProjection?.point ?? args.end
  if (wallSegmentsCoverSegment(resolvedStart, resolvedEnd, walls)) {
    return { ok: false, reason: 'covered-existing-wall' }
  }
  const segMinX = Math.min(resolvedStart[0], resolvedEnd[0]) - WALL_INTERSECTION_EPSILON
  const segMaxX = Math.max(resolvedStart[0], resolvedEnd[0]) + WALL_INTERSECTION_EPSILON
  const segMinZ = Math.min(resolvedStart[1], resolvedEnd[1]) - WALL_INTERSECTION_EPSILON
  const segMaxZ = Math.max(resolvedStart[1], resolvedEnd[1]) + WALL_INTERSECTION_EPSILON
  const rawCrossings: WallSegmentIntersection[] = []
  for (const wall of joinable) {
    const pad = Math.abs(wall.curveOffset ?? 0)
    if (
      Math.max(wall.start[0], wall.end[0]) + pad < segMinX ||
      Math.min(wall.start[0], wall.end[0]) - pad > segMaxX ||
      Math.max(wall.start[1], wall.end[1]) + pad < segMinZ ||
      Math.min(wall.start[1], wall.end[1]) - pad > segMaxZ
    )
      continue
    if (isCurvedWall(wall)) {
      for (const c of curvedSegmentIntersections(resolvedStart, resolvedEnd, wall))
        rawCrossings.push(c)
    } else {
      const c = straightSegmentIntersection(resolvedStart, resolvedEnd, wall)
      if (c !== null) rawCrossings.push(c)
    }
  }
  const crossings = rawCrossings
    .map((crossing) => joinCrossingAtNearbyWallEndpoint(crossing, joinable))
    .filter(
      ({ draftT }) => draftT > WALL_INTERSECTION_EPSILON && draftT < 1 - WALL_INTERSECTION_EPSILON,
    )
    .sort((left, right) => left.draftT - right.draftT)
  const splitPoints = crossings.reduce<WallPlanPoint[]>((points, crossing) => {
    if (!points.some((point) => distanceSquared(point, crossing.point) <= 1e-12)) {
      points.push(crossing.point)
    }
    return points
  }, [])
  const vertices = [resolvedStart, ...splitPoints, resolvedEnd]

  if (
    vertices.some(
      (start, index) =>
        index < vertices.length - 1 && !isSegmentLongEnough(start, vertices[index + 1]!),
    )
  ) {
    return { ok: false, reason: 'segment-too-short' }
  }

  const wallProperties: Partial<WallNode> = { ...(args.wallDefaults ?? {}) }
  delete wallProperties.id
  delete wallProperties.parentId
  delete wallProperties.children
  delete wallProperties.links
  const existingWallCount = queryWalls(nodes).length
  const drawnWalls = vertices.slice(0, -1).map((start, index) =>
    WallSchema.parse({
      ...wallProperties,
      id: index === 0 && args.rejoin ? args.rejoin.wall.id : args.mintId?.(),
      name: `Wall ${existingWallCount + index + 1}`,
      start,
      end: vertices[index + 1]!,
    }),
  )
  const insertedWalls = withFoundationConstruction(
    nodes,
    args.levelId,
    [...walls, ...drawnWalls],
    drawnWalls,
    wallProperties,
  )
  const splitWalls = new Map<WallNode['id'], number[]>()
  const addSplitParameter = (wallId: WallNode['id'], wallT: number) => {
    const parameters = splitWalls.get(wallId) ?? []
    if (!parameters.some((candidate) => Math.abs(candidate - wallT) <= WALL_INTERSECTION_EPSILON)) {
      parameters.push(wallT)
    }
    splitWalls.set(wallId, parameters)
  }
  for (const projection of [startProjection, endProjection]) {
    if (projection?.wall) {
      addSplitParameter(projection.wall.id, projection.wallT)
    }
  }
  for (const crossing of crossings) {
    if (
      crossing.wallT <= WALL_INTERSECTION_EPSILON ||
      crossing.wallT >= 1 - WALL_INTERSECTION_EPSILON
    ) {
      continue
    }
    addSplitParameter(crossing.wallId, crossing.wallT)
  }
  const splitPlans = [...splitWalls].flatMap(([wallId, parameters]) => {
    const wall = walls.find((candidate) => candidate.id === wallId)
    const mintId = args.keepDivided ? ownFirst(wallId, args.mintId) : args.mintId
    const split = wall ? splitWall(wall, parameters, nodes, mintId) : null
    return split ? [[wallId, split] as const] : []
  })
  const joinUpdates = planDrawnJoins(
    walls,
    args.levelId,
    splitPlans,
    insertedWalls,
    args.rejoin,
    args.byHand
      ? new Set(walls.filter((wall) => !joinable.includes(wall)).map(({ id }) => id))
      : undefined,
  )
  const replacementWalls = splitPlans.flatMap(([, split]) => split.create)
  // Rooms name the walls that enclose them; a split wall's replacements take
  // its place, as they do for an explicit division or a merge.
  const replacements = new Map(
    splitPlans.map(([wallId, split]): [string, string[]] => [
      wallId,
      split.create.map((wall) => wall.id),
    ]),
  )
  const zoneUpdates =
    replacements.size > 0
      ? queryNodes<ZoneNode>(nodes, { type: 'zone', parentId: args.levelId }).flatMap((node) =>
          node.boundaryWallIds.some((id) => replacements.has(id))
            ? [
                {
                  id: node.id,
                  data: {
                    boundaryWallIds: node.boundaryWallIds.flatMap(
                      (id) => replacements.get(id) ?? [id],
                    ),
                  },
                },
              ]
            : [],
        )
      : []
  const plan: WallInsertionPlan = {
    changes: {
      create: [...replacementWalls, ...insertedWalls].map((node) => ({
        node,
        parentId: args.levelId,
      })),
      update: [...splitPlans.flatMap(([, split]) => split.update), ...zoneUpdates, ...joinUpdates],
      delete: splitPlans.map(([wallId]) => wallId as AnyNodeId),
    },
    insertedWalls,
    terminalWallId: insertedWalls.at(-1)!.id,
    resolvedStart,
    resolvedEnd,
  }
  return { ok: true, plan: args.keepDivided ? keepDivided(nodes, splitPlans, plan) : plan }
}

/**
 * The stretches of `start` → `end` no line already closes rooms along: an invisible wall on it or
 * a straight wall's reference line. Two lines on top of each other close no room; they leave a
 * sliver between them.
 */
function uncoveredStretches(
  start: WallPlanPoint,
  end: WallPlanPoint,
  lines: readonly { start: WallPlanPoint; end: WallPlanPoint }[],
): [WallPlanPoint, WallPlanPoint][] {
  const length = Math.hypot(end[0] - start[0], end[1] - start[1])
  const dir = [(end[0] - start[0]) / length, (end[1] - start[1]) / length] as const
  const along = (point: WallPlanPoint) =>
    (point[0] - start[0]) * dir[0] + (point[1] - start[1]) * dir[1]
  const at = (t: number): WallPlanPoint =>
    t <= 0 ? start : t >= length ? end : [start[0] + dir[0] * t, start[1] + dir[1] * t]
  const covered = lines
    .flatMap((line) => {
      if (
        distanceToLine(line.start, start, end) > 1e-3 ||
        distanceToLine(line.end, start, end) > 1e-3
      )
        return []
      const a = along(line.start)
      const b = along(line.end)
      const lo = Math.max(0, Math.min(a, b))
      const hi = Math.min(length, Math.max(a, b))
      return hi - lo > 1e-6 ? [[lo, hi] as const] : []
    })
    .sort((a, b) => a[0] - b[0])
  const stretches: [WallPlanPoint, WallPlanPoint][] = []
  let reach = 0
  for (const [lo, hi] of covered) {
    if (lo > reach + 1e-6) stretches.push([at(reach), at(lo)])
    reach = Math.max(reach, hi)
  }
  if (reach < length - 1e-6) stretches.push([at(reach), at(length)])
  return stretches
}

/**
 * An invisible wall drawn `start` → `end` (a room divider): a room separator, so
 * rooms close on it as on a wall, but it is no wall and cuts none. An end landing on a wall joins
 * it on its reference line, where the room graph meets it (a join inside a corner block takes the
 * corner), and the line breaks either side of a wall it crosses so each piece tees into it. A
 * stretch drawn over an invisible wall or along a wall's reference line adds nothing. Null when
 * nothing is left to add, or it would be too short.
 */
export function planSeparatorInsertion(
  nodes: Record<AnyNodeId, AnyNode>,
  args: {
    levelId: AnyNodeId
    start: WallPlanPoint
    end: WallPlanPoint
    joinRadius: number
    mintId?: () => string
  },
): {
  changes: WallTopologyChanges
  separators: SeparatorNode[]
  resolvedStart: WallPlanPoint
  resolvedEnd: WallPlanPoint
} | null {
  const walls = levelWalls(nodes, args.levelId)
  const resolvedStart =
    nearestWallProjection(args.start, walls, args.joinRadius)?.point ?? args.start
  const resolvedEnd = nearestWallProjection(args.end, walls, args.joinRadius)?.point ?? args.end
  if (!isSegmentLongEnough(resolvedStart, resolvedEnd)) return null
  const segMinX = Math.min(resolvedStart[0], resolvedEnd[0]) - WALL_INTERSECTION_EPSILON
  const segMaxX = Math.max(resolvedStart[0], resolvedEnd[0]) + WALL_INTERSECTION_EPSILON
  const segMinZ = Math.min(resolvedStart[1], resolvedEnd[1]) - WALL_INTERSECTION_EPSILON
  const segMaxZ = Math.max(resolvedStart[1], resolvedEnd[1]) + WALL_INTERSECTION_EPSILON
  const rawCrossings: WallSegmentIntersection[] = []
  for (let i = 0; i < walls.length; i++) {
    const wall = walls[i]!
    const pad = Math.abs(wall.curveOffset ?? 0)
    if (
      Math.max(wall.start[0], wall.end[0]) + pad < segMinX ||
      Math.min(wall.start[0], wall.end[0]) - pad > segMaxX ||
      Math.max(wall.start[1], wall.end[1]) + pad < segMinZ ||
      Math.min(wall.start[1], wall.end[1]) - pad > segMaxZ
    )
      continue
    if (isCurvedWall(wall)) {
      for (const c of curvedSegmentIntersections(resolvedStart, resolvedEnd, wall))
        rawCrossings.push(c)
    } else {
      const c = straightSegmentIntersection(resolvedStart, resolvedEnd, wall)
      if (c !== null) rawCrossings.push(c)
    }
  }
  const crossings = rawCrossings
    .map((crossing) => joinCrossingAtNearbyWallEndpoint(crossing, walls))
    .filter(
      ({ draftT }) => draftT > WALL_INTERSECTION_EPSILON && draftT < 1 - WALL_INTERSECTION_EPSILON,
    )
    .sort((left, right) => left.draftT - right.draftT)
  const vertices = [resolvedStart]
  for (const { point } of crossings)
    if (!vertices.some((vertex) => distanceSquared(vertex, point) <= 1e-12)) vertices.push(point)
  vertices.push(resolvedEnd)
  const lines = [
    ...queryNodes<SeparatorNode>(nodes, { type: 'separator', parentId: args.levelId }),
    ...walls.filter((wall) => !isCurvedWall(wall)),
  ]
  const separators = vertices
    .slice(0, -1)
    .flatMap((start, index) => uncoveredStretches(start, vertices[index + 1]!, lines))
    .filter(([from, to]) => isSegmentLongEnough(from, to))
    .map(([start, end]) =>
      SeparatorNode.parse({ id: args.mintId?.(), parentId: args.levelId, start, end }),
    )
  if (!separators.length) return null
  return {
    changes: {
      create: separators.map((node) => ({ node, parentId: args.levelId })),
      update: [],
      delete: [],
    },
    separators,
    resolvedStart,
    resolvedEnd,
  }
}

function distanceToLine(point: WallPlanPoint, a: WallPlanPoint, b: WallPlanPoint) {
  const length = Math.hypot(b[0] - a[0], b[1] - a[1])
  return Math.abs((point[0] - a[0]) * (b[1] - a[1]) - (point[1] - a[1]) * (b[0] - a[0])) / length
}

/** Where two straight walls' lines meet, if they meet at a real angle, and where along `target`. */
function lineMeeting(wall: WallNode, target: WallNode) {
  const r = [wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]]
  const u = [target.end[0] - target.start[0], target.end[1] - target.start[1]]
  const denominator = r[0]! * u[1]! - r[1]! * u[0]!
  if (Math.abs(denominator) < 0.5 * Math.hypot(r[0]!, r[1]!) * Math.hypot(u[0]!, u[1]!)) return null
  const qp = [target.start[0] - wall.start[0], target.start[1] - wall.start[1]]
  const t = (qp[0]! * u[1]! - qp[1]! * u[0]!) / denominator
  return {
    point: [wall.start[0] + t * r[0]!, wall.start[1] + t * r[1]!] as WallPlanPoint,
    targetT: (qp[0]! * r[1]! - qp[1]! * r[0]!) / denominator,
  }
}

function planWallEndJoin(...args: Parameters<typeof wallEndJoined>): WallJoinResult {
  try {
    return wallEndJoined(...args)
  } catch (error) {
    if (error instanceof WallJoinError) return { ok: false, reason: 'joins-apart' }
    throw error
  }
}

function wallEndJoined(
  nodes: Readonly<Record<string, AnyNode>>,
  openEnd: OpenWallEnd,
  cornerPoint?: WallPlanPoint,
  keepDivided = false,
): WallJoinResult {
  const wall = nodes[openEnd.wallId]
  if (
    !hasNativeTrait(wall, 'joins') ||
    !wall.parentId ||
    distanceSquared(wall[openEnd.end], openEnd.point) > 1e-12
  )
    return { ok: false, reason: 'stale-end' }
  const candidate = openEnd.candidate
  const target = candidate ? nodes[candidate.wallId] : undefined
  if (
    !candidate ||
    !hasNativeTrait(target, 'joins') ||
    target.id === wall.id ||
    target.parentId !== wall.parentId
  )
    return { ok: false, reason: 'no-target' }
  const straight = !isCurvedWall(wall) && !isCurvedWall(target)
  // Where the wall, run on or cut back along its own axis, meets the target's line: joining
  // there never tilts it.
  const meet = straight ? lineMeeting(wall, target) : null
  const near = (a: WallPlanPoint, b: WallPlanPoint) => distanceSquared(a, b) <= 0.35 ** 2
  let point = candidate.point
  // The target's open end slides along its own axis to the meeting point too.
  let targetEnd: 'start' | 'end' | null = null
  if (candidate.kind === 'endpoint') {
    const endpoint = [target.start, target.end].some((end) => distanceSquared(end, point) <= 1e-12)
      ? point
      : (() => {
          const found = wallEndJoinCandidate(nodes, wall.parentId, wall.id, openEnd.end)?.candidate
          return found?.wallId === target.id ? found.point : undefined
        })()
    const key = (['start', 'end'] as const).find(
      (end) => endpoint && distanceSquared(target[end], endpoint) <= 1e-12,
    )
    if (!key) return { ok: false, reason: 'no-target' }
    point = target[key]
    const onOwnAxis = straight && distanceToLine(point, wall.start, wall.end) <= 1e-4
    if (!onOwnAxis && meet && near(meet.point, openEnd.point) && near(meet.point, point)) {
      // A join holds the end too where no other wall ends exactly there: along another wall, or in
      // older scenes up to 1 mm apart.
      const shared =
        target.links?.some((link) => link.port === key && link.target !== wall.id) ||
        queryWalls(nodes, wall.parentId).some(
          (node) =>
            node.id !== target.id &&
            node.id !== wall.id &&
            (distanceSquared(node.start, point) <= 1e-12 ||
              distanceSquared(node.end, point) <= 1e-12),
        )
      if (!shared) targetEnd = key
      if (!shared || (meet.targetT > 0 && meet.targetT < 1)) point = meet.point
    }
  } else if (meet && meet.targetT > 0 && meet.targetT < 1 && near(meet.point, openEnd.point)) {
    point = meet.point
  } else {
    const projection = nearestWallProjection(
      point,
      [target],
      isCurvedWall(target) ? 0.04 : WALL_INTERSECTION_EPSILON,
    )
    if (!projection) return { ok: false, reason: 'no-target' }
    point = projection.point
  }
  // A squared corner keeps the straight join's shape: the target's open end, if it slides, slides
  // to the corner too.
  if (cornerPoint) point = cornerPoint
  if (!near(point, openEnd.point)) return { ok: false, reason: 'no-target' }
  // Turning the wall would leave the walls that end along it standing off its line.
  if (
    straight &&
    wall.links?.some(({ port }) => port === 'through') &&
    distanceToLine(point, wall.start, wall.end) > 0.001
  )
    return { ok: false, reason: 'turns-joined-wall' }
  const nextWall = { ...wall, [openEnd.end]: point }
  const nextTarget = targetEnd ? { ...target, [targetEnd]: point } : null
  if (
    !isSegmentLongEnough(nextWall.start, nextWall.end) ||
    (nextTarget && !isSegmentLongEnough(nextTarget.start, nextTarget.end))
  )
    return { ok: false, reason: 'segment-too-short' }
  const nextLength = wallLength(nextWall)
  const adjusted = editRecord(nodes) as Record<AnyNodeId, AnyNode>
  const attachmentUpdates: WallTopologyChanges['update'] = []
  adjusted[wall.id] = nextWall
  if (nextTarget) adjusted[target.id] = nextTarget
  const remapAttachments = (before: WallNode, after: WallNode) => {
    const length = wallLength(after)
    const dx = (after.end[0] - after.start[0]) / length
    const dz = (after.end[1] - after.start[1]) / length
    const oldLength = wallLength(before)
    for (const attachment of wallAttachments(before, adjusted)) {
      const span = wallAttachmentSpan(attachment)
      if (!span) return false
      const oldPoint = getWallCurveFrameAt(before, span.center / oldLength).point
      const projection = isCurvedWall(after)
        ? projectPointOntoWallCenterline([oldPoint.x, oldPoint.y], after)
        : null
      if (isCurvedWall(after) && !projection) return false
      const center = projection
        ? projection.wallT * length
        : (oldPoint.x - after.start[0]) * dx + (oldPoint.y - after.start[1]) * dz
      if (
        center - (span.center - span.min) < -1e-4 ||
        center + (span.max - span.center) > length + 1e-4
      )
        return false
      const data = remapAttachment(attachment, after, center, before, nodes, adjusted)!
      adjusted[attachment.id] = { ...attachment, ...data } as AnyNode
      attachmentUpdates.push({ id: attachment.id, data })
    }
    return true
  }
  if (!remapAttachments(wall, nextWall) || (nextTarget && !remapAttachments(target, nextTarget)))
    return { ok: false, reason: 'attachment-outside-wall' }
  delete adjusted[wall.id]
  let insertion: WallInsertionResult
  if (isCurvedWall(wall)) {
    const split =
      candidate.kind === 'body'
        ? planWallSplitAtPoint(adjusted, {
            levelId: wall.parentId as AnyNodeId,
            point,
            radius: WALL_INTERSECTION_EPSILON,
            keepDivided,
          })
        : {
            ok: true as const,
            plan: { point, changes: { create: [], update: [], delete: [] } as WallTopologyChanges },
          }
    if (!split.ok) return { ok: false, reason: 'no-target' }
    const pieces = split.plan.changes.create
      .map((c) => c.node)
      .filter((node) => hasNativeTrait(node, 'joins'))
    if (keepDivided && pieces.length) {
      const first = split.plan.changes.update.find(({ id }) => id === target.id)?.data
      pieces.unshift({ ...adjusted[target.id as AnyNodeId], ...first } as WallNode)
    }
    split.plan.changes.update.push(
      ...planDrawnJoins(
        levelWalls(adjusted, wall.parentId),
        wall.parentId!,
        pieces.length ? [[target.id, { create: pieces }]] : [],
        [nextWall],
        { wall, end: openEnd.end },
      ),
    )
    const replacementIds = pieces.map(({ id }) => id)
    if (pieces.length)
      for (const node of queryNodes<ZoneNode>(nodes, { type: 'zone' })) {
        if (node.boundaryWallIds.includes(target.id))
          split.plan.changes.update.push({
            id: node.id,
            data: {
              boundaryWallIds: node.boundaryWallIds.flatMap((id) =>
                id === target.id ? replacementIds : [id],
              ),
            },
          })
      }
    insertion = {
      ok: true,
      plan: {
        changes: split.plan.changes,
        insertedWalls: [nextWall],
        terminalWallId: wall.id,
        resolvedStart: nextWall.start,
        resolvedEnd: nextWall.end,
      },
    }
  } else
    insertion = planWallInsertion(adjusted, {
      levelId: wall.parentId as AnyNodeId,
      start: nextWall.start,
      end: nextWall.end,
      joinRadius: WALL_INTERSECTION_EPSILON,
      wallDefaults: nextWall,
      keepDivided,
      rejoin: { wall, end: openEnd.end },
    })
  if (!insertion.ok) return insertion
  const insertedIds = new Set(insertion.plan.insertedWalls.map((segment) => segment.id))
  let replacements: WallNode[]
  let updates = attachmentUpdates
  if (insertion.plan.insertedWalls.length === 1) {
    replacements = [nextWall]
  } else {
    const parameters = insertion.plan.insertedWalls
      .slice(0, -1)
      .map(
        (segment) =>
          Math.hypot(segment.end[0] - nextWall.start[0], segment.end[1] - nextWall.start[1]) /
          nextLength,
      )
    let index = 0
    const split = splitWall(nextWall, parameters, adjusted, () =>
      index++ === 0 ? wall.id : insertion.plan.insertedWalls[index - 1]!.id,
    )
    if (!split) return { ok: false, reason: 'attachment-straddles-junction' }
    replacements = split.create.map((segment) => ({ ...segment, parentId: wall.parentId }))
    updates = [...attachmentUpdates, ...split.update]
  }
  for (const [i, replacement] of replacements.entries())
    replacement.links = insertion.plan.insertedWalls[i]!.links
  const zoneUpdates: WallTopologyChanges['update'] =
    replacements.length > 1
      ? queryNodes<ZoneNode>(nodes, { type: 'zone' }).flatMap((node) =>
          node.boundaryWallIds.includes(wall.id)
            ? [
                {
                  id: node.id,
                  data: {
                    boundaryWallIds: (
                      (
                        insertion.plan.changes.update.find((update) => update.id === node.id)
                          ?.data as Partial<typeof node>
                      )?.boundaryWallIds ?? node.boundaryWallIds
                    ).flatMap((id) =>
                      id === wall.id ? replacements.map((segment) => segment.id) : [id],
                    ),
                  },
                },
              ]
            : [],
        )
      : []
  const mergedUpdates = new Map<AnyNodeId, Partial<AnyNode>>()
  for (const update of [
    ...(nextTarget && targetEnd && !insertion.plan.changes.delete.includes(target.id)
      ? [{ id: target.id, data: { [targetEnd]: point } }]
      : []),
    ...insertion.plan.changes.update,
    ...zoneUpdates,
    ...updates,
    { id: wall.id, data: replacements[0]! },
  ])
    mergedUpdates.set(update.id, {
      ...mergedUpdates.get(update.id),
      ...update.data,
    } as Partial<AnyNode>)
  return {
    ok: true,
    plan: {
      changes: {
        create: [
          ...insertion.plan.changes.create.filter(
            ({ node }) => !insertedIds.has(node.id as WallNode['id']),
          ),
          ...replacements.slice(1).map((node) => ({ node, parentId: wall.parentId as AnyNodeId })),
        ],
        update: [...mergedUpdates].map(([id, data]) => ({ id, data })),
        delete: insertion.plan.changes.delete,
        divided: new Map<string, AnyNodeId>([
          ...(insertion.plan.changes.divided ?? []),
          ...replacements.slice(1).map(({ id }) => [id as string, wall.id as AnyNodeId] as const),
        ]),
      },
      insertedWalls: replacements,
      terminalWallId: replacements.at(-1)!.id,
      resolvedStart: nextWall.start,
      resolvedEnd: nextWall.end,
    },
  }
}

/**
 * Where `line` meets a wall turning about `pivot` once their corner, now at `through`, snaps to the
 * nearest 45° step. Null when it is already exact, more than the tolerance off, or the meeting
 * leaves `line`'s segment on a side that `lineEnd` (the end of `line` that may slide) cannot reach.
 */
function squaredCorner(
  pivot: WallPlanPoint,
  through: WallPlanPoint,
  line: WallNode,
  lineEnd: 'start' | 'end' | null,
): WallPlanPoint | null {
  const ux = line.end[0] - line.start[0]
  const uz = line.end[1] - line.start[1]
  const rx = through[0] - pivot[0]
  const rz = through[1] - pivot[1]
  const angle = Math.atan2(ux * rz - uz * rx, ux * rx + uz * rz)
  const exactAngle = Math.round(angle / WALL_JOIN_CORNER_STEP) * WALL_JOIN_CORNER_STEP
  if (
    Math.abs(Math.sin(exactAngle)) < WALL_INTERSECTION_EPSILON ||
    Math.abs(angle - exactAngle) < WALL_INTERSECTION_EPSILON ||
    Math.abs(angle - exactAngle) > WALL_JOIN_ANGLE_TOLERANCE + 1e-12
  )
    return null
  const lineLength = Math.hypot(ux, uz)
  const dx = (ux * Math.cos(exactAngle) - uz * Math.sin(exactAngle)) / lineLength
  const dz = (ux * Math.sin(exactAngle) + uz * Math.cos(exactAngle)) / lineLength
  const denominator = dx * uz - dz * ux
  const qx = line.start[0] - pivot[0]
  const qz = line.start[1] - pivot[1]
  const reach = (qx * uz - qz * ux) / denominator
  const lineT = (qx * dz - qz * dx) / denominator
  if (reach <= WALL_MIN_LENGTH) return null
  if (lineEnd === null ? lineT < 0 || lineT > 1 : lineEnd === 'end' ? lineT <= 0 : lineT >= 1)
    return null
  return [pivot[0] + reach * dx, pivot[1] + reach * dz]
}

const otherEnd = (end: 'start' | 'end') => (end === 'start' ? 'end' : 'start')

/** Repair one reference endpoint, including host splits and opening rehosting, in one scene batch. */
export function planJoinOpenWallEnd(
  nodes: Readonly<Record<string, AnyNode>>,
  openEnd: OpenWallEnd,
  keepDivided = false,
): WallJoinResult {
  const straight = planWallEndJoin(nodes, openEnd, undefined, keepDivided)
  if (!straight.ok) return straight
  const wall = nodes[openEnd.wallId] as WallNode
  const target = nodes[openEnd.candidate!.wallId] as WallNode
  if (isCurvedWall(wall) || isCurvedWall(target)) return straight
  const fixedEnd = otherEnd(openEnd.end)
  const point = openEnd.end === 'start' ? straight.plan.resolvedStart : straight.plan.resolvedEnd
  // An L near miss: the straight join slid the target's open end onto the corner as well.
  const slid = straight.plan.changes.update.find(({ id }) => id === target.id)?.data as
    | Partial<WallNode>
    | undefined
  const targetEnd =
    (['start', 'end'] as const).find((end) => {
      const moved = slid?.[end]
      return moved !== undefined && distanceSquared(moved, point) <= 1e-12
    }) ?? null
  // Square by turning one wall about its anchored end. In an L either wall may turn; the one that
  // moves the corner least wins (then the lower id), so both ends of the gap plan the same join.
  const options = [
    { turned: wall, corner: squaredCorner(wall[fixedEnd], point, target, targetEnd) },
    ...(targetEnd
      ? [
          {
            turned: target,
            corner: squaredCorner(target[otherEnd(targetEnd)], point, wall, openEnd.end),
          },
        ]
      : []),
  ]
    .flatMap(({ turned, corner }) => {
      // Turned, it would leave the walls that end along it.
      if (!corner || turned.links.some(({ port }) => port === 'through')) return []
      const move = distanceSquared(corner, point)
      const maxMove = Math.max(
        WALL_JOIN_CORNER_MOVE_FLOOR,
        WALL_JOIN_CORNER_LENGTH_RATIO * wallLength(turned),
      )
      return move <= maxMove ** 2 ? [{ turned, corner, move }] : []
    })
    .sort((a, b) =>
      Math.abs(a.move - b.move) > 1e-9 ? a.move - b.move : a.turned.id.localeCompare(b.turned.id),
    )
  for (const { corner } of options) {
    const squared = planWallEndJoin(nodes, openEnd, corner, keepDivided)
    if (!squared.ok || squared.plan.insertedWalls.length !== 1) continue
    const joined = squared.plan.insertedWalls[0]!
    const divided = new Set<string>(squared.plan.changes.divided?.values())
    // Only the open ends move: anchored junctions and every other wall keep their geometry.
    if (
      distanceSquared(joined[fixedEnd], wall[fixedEnd]) > 1e-12 ||
      distanceSquared(joined[openEnd.end], corner) > 1e-12 ||
      squared.plan.changes.delete.some((id) => id !== target.id) ||
      squared.plan.changes.update.some(({ id, data }) => {
        if (id === wall.id || !hasNativeTrait(nodes[id], 'joins')) return false
        // Divided where the corner lands, it stands where it stood.
        if (id === target.id && divided.has(id)) return false
        const moved = data as Partial<WallNode>
        if (!(moved.start || moved.end)) return false
        return !(
          id === target.id &&
          targetEnd &&
          !moved[otherEnd(targetEnd)] &&
          distanceSquared(moved[targetEnd]!, corner) <= 1e-12
        )
      })
    )
      continue
    return squared
  }
  return straight
}

function isFrozenRingTupleArray(ring: ReadonlyArray<readonly [number, number]>): boolean {
  if (!Object.isFrozen(ring)) return false
  for (let i = 0; i < ring.length; i += 1) {
    if (!Object.isFrozen(ring[i])) return false
  }
  return true
}

function isFrozenIndexedNode(node: AnyNode): boolean {
  if (!Object.isFrozen(node)) return false
  if (isRoomBoundary(node)) {
    return Object.isFrozen(node.start) && Object.isFrozen(node.end)
  }
  if (hasNativeTrait(node, 'polygon') || node.type === 'zone' || node.type === 'ceiling') {
    if (!isFrozenRingTupleArray(node.polygon)) return false
    if (node.holes) {
      if (!Object.isFrozen(node.holes)) return false
      for (let i = 0; i < node.holes.length; i += 1) {
        if (!isFrozenRingTupleArray(node.holes[i]!)) return false
      }
    }
    if (hasNativeTrait(node, 'polygon') && node.zoneIds && !Object.isFrozen(node.zoneIds))
      return false
  }
  return true
}

/**
 * The level's open wall ends as they stand, and `joined`: one of them with its candidate moved to
 * where Join walls will put the end, so a preview draws the join it makes. Planning a join is most
 * of the work, so ask only for ends that are shown. `nodes` must hold what the walls host: an
 * opening can turn a squared corner back into a straight join. Room detection (room-graph) stays
 * planner-free.
 */
export function openWallEnds(nodes: Readonly<Record<string, AnyNode>>, levelId: string) {
  const indexed = finishSteps(indexNodeRecordSteps(nodes, isFrozenIndexedNode))
  const planned = new Map<OpenWallEnd, OpenWallEnd>()
  const plan = (end: OpenWallEnd): OpenWallEnd => {
    if (!end.candidate) return end
    const result = planJoinOpenWallEnd(indexed, end)
    if (!result.ok) return end
    const point = end.end === 'start' ? result.plan.resolvedStart : result.plan.resolvedEnd
    return { ...end, candidate: { ...end.candidate, point } }
  }
  return {
    ends: detectOpenWallEnds(indexed, levelId),
    joined: (end: OpenWallEnd): OpenWallEnd => {
      const known = planned.get(end) ?? plan(end)
      planned.set(end, known)
      return known
    },
  }
}

/** Every open wall end of the level, joined. */
export function findOpenWallEnds(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): OpenWallEnd[] {
  const { ends, joined } = openWallEnds(nodes, levelId)
  return ends.map(joined)
}

/** Fold drop-time connections into the move's atomic batch, including linked moved walls. */
export function planWallEndRejoins(
  nodes: Readonly<Record<string, AnyNode>>,
  wallIds: readonly string[],
  radius: number,
  changes: WallTopologyChanges,
): WallTopologyChanges {
  const draft = editRecord(nodes) as Record<AnyNodeId, AnyNode>
  const creates = new Map<AnyNodeId, WallTopologyChanges['create'][number]>()
  const updates = new Map<AnyNodeId, Partial<AnyNode>>()
  const deletes = new Set<AnyNodeId>()
  const divided = new Map<string, AnyNodeId>()
  const fold = (patch: WallTopologyChanges) => {
    for (const [piece, host] of patch.divided ?? []) divided.set(piece, divided.get(host) ?? host)
    for (const id of patch.delete) {
      delete draft[id]
      updates.delete(id)
      if (!creates.delete(id)) deletes.add(id)
    }
    for (const entry of patch.create) {
      creates.set(entry.node.id, entry)
      draft[entry.node.id] = {
        ...entry.node,
        parentId: entry.parentId ?? entry.node.parentId,
      } as AnyNode
    }
    for (const { id, data } of patch.update) {
      if (!draft[id]) continue
      draft[id] = { ...draft[id], ...data } as AnyNode
      const created = creates.get(id)
      if (created) creates.set(id, { ...created, node: draft[id] })
      else updates.set(id, { ...updates.get(id), ...data } as Partial<AnyNode>)
    }
  }
  // An end that has left a corner is out of it before the next join is planned there.
  const release = (ids: readonly string[]) => {
    const walls = ids.map((id) => draft[id as AnyNodeId]).filter((w) => hasNativeTrait(w, 'joins'))
    for (const wall of survivingJoins(draft, walls, new Set(ids))) {
      const { links } = draft[wall.id as AnyNodeId] as WallNode
      if (links !== wall.links)
        fold({ create: [], update: [{ id: wall.id as AnyNodeId, data: { links } }], delete: [] })
    }
  }
  fold(changes)
  release(changes.update.map(({ id }) => id))
  for (const wallId of wallIds)
    for (const end of ['start', 'end'] as const) {
      const wall = draft[wallId as AnyNodeId]
      const original = nodes[wallId]
      if (!hasNativeTrait(wall, 'joins') || !wall.parentId) continue
      // A linked wall's far end stays put; the drop only connects ends it moved.
      if (hasNativeTrait(original, 'joins') && distanceSquared(original[end], wall[end]) <= 1e-12)
        continue
      // Still on the wall it ended along: that join came with it, and the wall stays whole.
      if (wall.links?.some(({ port, targetPort }) => port === end && targetPort === 'through'))
        continue
      const openEnd = wallEndJoinCandidate(draft, wall.parentId, wallId, end)
      if (!openEnd?.candidate || openEnd.reason === 'parallel') continue
      const distance = distanceSquared(openEnd.point, openEnd.candidate.point)
      if (distance > radius ** 2) continue
      // Moving ends and a bridge made by this very drop are settled as
      // one group by the move planner. Only a stationary neighbour needs
      // its own endpoint join here, before the new links have been written.
      if (
        distance < 1e-12 &&
        openEnd.candidate.kind === 'endpoint' &&
        (wallIds.includes(openEnd.candidate.wallId) ||
          creates.has(openEnd.candidate.wallId as AnyNodeId))
      )
        continue
      // An end already on the host needs a split, not a second rotation
      // around the opposite end that was just snapped by this drop.
      const result =
        distance < 1e-12
          ? planWallEndJoin(draft, openEnd, undefined, true)
          : planJoinOpenWallEnd(draft, openEnd, true)
      if (!result.ok) continue
      fold(result.plan.changes)
      release(result.plan.changes.update.map(({ id }) => id))
    }
  return {
    create: [...creates.values()],
    update: [...updates].map(([id, data]) => ({ id, data })),
    delete: [...deletes],
    ...(divided.size > 0 && { divided }),
  }
}
