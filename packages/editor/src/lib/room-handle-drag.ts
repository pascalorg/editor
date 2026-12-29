import {
  type AnyNode,
  type AnyNodeId,
  applyToScratch,
  createSceneApi,
  diffStructure,
  floorPlateGestureMinimum,
  generateId,
  getStoredLevelHeight,
  getWallBaseElevationForNodes,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallEffectiveHeightForNodes,
  getWallFaceOffsets,
  groundFloorConstruction,
  type HandleEditPlan,
  isNativeWall,
  mezzanineMaxElevation,
  nodeAt,
  noWallEdit,
  type Point,
  planWallDivision,
  planWallLines,
  readWallLevel,
  roomFloorElevation,
  roomFloorElevationOffset,
  roomOwnPlate,
  SEPARATOR_JOIN_REACH,
  type SeparatorNode,
  type SeparatorSpan,
  type StructureNodes,
  separatorFloorElevation,
  setRoomFloorConstruction,
  setZoneEdges,
  setZoneIntent,
  structureChangeBatch,
  translateSeparators,
  upperFloorHeightControl,
  useLiveNodeOverrides,
  useScene,
  type WallLevel,
  type WallNode,
  type WallPushArrowPayload,
  wallEdit,
  withPlannedIds,
} from '@pascal-app/core'
import { flushSync as flushScene } from '@react-three/fiber'
import { flushSync } from 'react-dom'
import type { Ray } from 'three'
import { create } from 'zustand'
import { type ShownPlan, shownAs } from '../components/editor/handles/descriptor-drag'
import { resolveResizeSnapValue } from '../components/editor/handles/resize-snap'
import { getRoomSelectionIndex } from '../hooks/use-selected-room'
import useEditor, { isGridSnapActive } from '../store/use-editor'
import { addedDrafts, clearHandleReadout, useHandleReadout } from '../store/use-handle-readout'
import { VIEW_2D } from '../store/view-layout'
import { commitOrSay } from './commit-or-say'
import { acceptEdit, editWords } from './edit-consent'
import { footprintHeightPatch, footprintHeightValue } from './floor-footprints'
import { clientToPlan } from './floorplan/plan-coords'
import { holdPress, isSceneTaken } from './held-press'
import { MEZZANINE_FAILED_MESSAGE, mezzanineConflictMessage } from './mezzanine-messages'
import { nodeWith } from './node-with'
import type { PressEvent } from './press'
import {
  mezzanineEdgeDimensions,
  type RoomDimension,
  sameRoomDimension,
  separatorEdgeDimensionRooms,
  type WallDimensionFaces,
  type WallSelectionDimension,
  wallPushDimensionRooms,
  wallPushDimensions,
  wallSelectionDimensions,
} from './room-push-dimensions'
import { applyRoomPlan } from './room-structure-commands'
import { levelSeparatorLines, separatorWallLine } from './separator-lines'
import { sfxEmitter } from './sfx-bus'
import { drawnEdit } from './shown-edit'
import type { SpatialPointerId } from './spatial-pointer-input'
import { wordedWallEdit } from './wall-edit'
import {
  nearestWallParallelTarget,
  publishWallParallelGuide,
  type WallParallelTarget,
  wallParallelTargets,
} from './wall-parallel-snap'
import { isWallRunFree } from './wall-run-snap'

export const ROOM_ELEVATION_DRAG_LABEL = 'room-elevation'
/** Scope label of every wall push: a selected wall's side arrow and a room's boundary arrow. */
export const WALL_PUSH_DRAG_LABEL = 'wall-push'
/** Scope label of a mezzanine edge push (its plate grows or shrinks). */
export const MEZZANINE_EDGE_DRAG_LABEL = 'mezzanine-edge'

/** The drag in flight, read by the preview overlays (handles hide while it runs). */
export type RoomHandleDrag =
  | {
      kind: 'elevation'
      zoneId: string
      levelId: string
      /** Handle spot and the room's outline, in level plan coordinates. */
      anchor: Point
      outline: Point[][]
      from: number
      value: number
    }
  | {
      kind: 'push'
      /** The room whose arrow started it; absent for a selected wall's own arrow. */
      zoneId?: string
      levelId: string
      wallId: string
      /** Arrow position and outward direction at rest, in level plan coordinates. */
      anchor: Point
      height: number
      outward: Point
      distance: number
      /** The pushed rooms' live widths, moving face to each facing parallel wall. */
      dimensions: RoomDimension[]
      /** What a person is told of it, and whether that keeps it from being built. */
      message?: string
      refused?: boolean
    }
  | {
      /** Several selected walls moved together: every one's live room widths. */
      kind: 'wall-group-push'
      levelId: string
      dimensions: RoomDimension[]
    }
  | {
      kind: 'mezzanine-edge'
      zoneId: string
      levelId: string
      /** The plate's walking surface, where the preview outline is drawn. */
      elevation: number
      /** The mezzanine outline the push would leave, in level plan coordinates. */
      outline: Point[]
      anchor: Point
      outward: Point
      distance: number
      /** The mezzanine's live widths, moving edge to each facing parallel edge. */
      dimensions: RoomDimension[]
      message?: string
    }

export const useRoomHandleDrag = create<{ drag: RoomHandleDrag | null }>(() => ({ drag: null }))

type Nodes = Record<string, AnyNode>

/**
 * The stretch of a wall a push moves: `[0, 1]` is the whole wall (its
 * neighbours follow through the junction planner), anything shorter is split
 * off first and only that piece moves. An edge of invisible walls carries its
 * stretches in `separators` (`wallId` is the first one's): they move as one
 * line, the invisible walls joined to them following (`translateSeparators`).
 */
export type WallPushSpan = {
  wallId: string
  t0: number
  t1: number
  separators?: readonly SeparatorSpan[]
}

/** One push/pull arrow: a selected wall's side arrow or a room's boundary arrow. */
export type WallPushHandle = WallPushSpan & {
  key: string
  /** Arrow position (plan) just outside the wall face it points out of. */
  position: Point
  /** Arrow height in the level frame (wall base included). */
  height: number
  outward: Point
  /** The wall's reference line as a coordinate along `outward` (grid snap lands it on the lattice). */
  line: number
}

const HANDLE_OFFSET = 0.27
const HANDLE_MIN_OFFSET = 0.33
const HANDLE_MIN_HEIGHT = 0.4
const HANDLE_TOP_INSET = 0.08
const WHOLE = 1e-4

/** The arrow for `[t0, t1]` of `wall`, outside its `side` face and pointing out of it. */
function wallPushHandle(
  nodes: Nodes,
  wall: WallNode,
  span: { t0: number; t1: number },
  side: 'a' | 'b',
  key: string,
): WallPushHandle | null {
  if (Math.hypot(wall.end[0] - wall.start[0], wall.end[1] - wall.start[1]) < 1e-6) return null
  const frame = getWallCurveFrameAt(wall, (span.t0 + span.t1) / 2)
  const outward: Point =
    side === 'a' ? [frame.normal.x, frame.normal.y] : [-frame.normal.x, -frame.normal.y]
  const offsets = getWallFaceOffsets(wall)
  const face = side === 'a' ? offsets.a : -offsets.b
  const offset = Math.max(face + HANDLE_OFFSET, HANDLE_MIN_OFFSET)
  const wallHeight = getWallEffectiveHeightForNodes(wall, nodes, 0.5)
  return {
    key,
    wallId: wall.id,
    t0: span.t0,
    t1: span.t1,
    position: [frame.point.x + outward[0] * offset, frame.point.y + outward[1] * offset],
    height:
      getWallBaseElevationForNodes(wall, nodes) +
      Math.max(wallHeight - HANDLE_TOP_INSET, HANDLE_MIN_HEIGHT),
    outward,
    line:
      ((wall.start[0] + wall.end[0]) / 2) * outward[0] +
      ((wall.start[1] + wall.end[1]) / 2) * outward[1],
  }
}

/** A selected wall's two side arrows (front, back): each pushes the whole wall. */
export function wallPushHandles(wall: WallNode, nodes: Nodes): WallPushHandle[] {
  return (['a', 'b'] as const).flatMap((side) => {
    const handle = wallPushHandle(nodes, wall, { t0: 0, t1: 1 }, side, `${wall.id}:${side}`)
    return handle ? [handle] : []
  })
}

type BoundarySpanRef = {
  boundaryId: string
  mode: 'body' | 'line'
  face: 'a' | 'b'
  t0: number
  t1: number
}

/**
 * One push/pull arrow per boundary wall span of the room, outside the wall's
 * far face, pointing away from the room — where the wall's own side arrow for
 * that face sits. `face` is the wall face the room lies on (`a` = front). Its
 * invisible walls get one arrow per straight edge (`separatorEdges`), lying
 * at `floor` (the room's floor height), where their dashed line is drawn.
 */
export function roomPushHandles(
  nodes: Nodes,
  spans: ReadonlyArray<BoundarySpanRef>,
  floor = 0,
): WallPushHandle[] {
  const walls = spans.flatMap((span) => {
    const wall = nodes[span.boundaryId]
    if (span.mode !== 'body' || !isNativeWall(wall)) return []
    const handle = wallPushHandle(
      nodes,
      wall,
      span,
      span.face === 'a' ? 'b' : 'a',
      `${span.boundaryId}:${span.face}:${span.t0.toFixed(4)}`,
    )
    return handle ? [handle] : []
  })
  const edges = separatorEdges(nodes, spans).map((edge) => {
    const first = edge.members[0]!
    return separatorPushHandle(
      edge,
      edge.outward,
      floor,
      `${first.separatorId}:${edge.face}:${first.t0.toFixed(4)}`,
    )
  })
  return [...walls, ...edges]
}

/** How far outside an invisible wall (m) its push arrow sits, as a mezzanine edge's does. */
const SEPARATOR_ARROW_OFFSET = 0.3
/** Its 3D arrow's lift over the floor: where the invisible wall's dashed line is drawn. */
const SEPARATOR_ARROW_LIFT = 0.02
/** An invisible-wall edge shorter than this (m) gets no arrow, as a mezzanine edge. */
const SEPARATOR_EDGE_MIN_LENGTH = 0.2
/** Stretches this far off each other's line (m) still run along one edge. */
const EDGE_IN_LINE = 0.01

type SeparatorEdge = {
  /** The stretches along the edge, in order. */
  members: SeparatorSpan[]
  start: Point
  end: Point
  /** Away from the room. */
  outward: Point
  face: 'a' | 'b'
}

/**
 * A room's invisible-wall stretches gathered into its straight edges: stretches
 * end to end on one line, the room on the same side, are one edge and push as
 * one (an edge drawn in two pieces, or broken where another one meets it). Ends
 * meet as far as the room graph joins them (`SEPARATOR_JOIN_REACH`).
 */
function separatorEdges(nodes: Nodes, spans: ReadonlyArray<BoundarySpanRef>): SeparatorEdge[] {
  const pieces = spans.flatMap((span): SeparatorEdge[] => {
    const separator = nodes[span.boundaryId]
    if (span.mode !== 'line' || separator?.type !== 'separator') return []
    const dx = separator.end[0] - separator.start[0]
    const dz = separator.end[1] - separator.start[1]
    const length = Math.hypot(dx, dz)
    if (length < 1e-6 || span.t1 - span.t0 < WHOLE) return []
    // Face `a` is the +normal side: the arrow points the other way, off the room.
    const sign = span.face === 'a' ? -1 : 1
    const at = (t: number): Point => [separator.start[0] + dx * t, separator.start[1] + dz * t]
    return [
      {
        members: [{ separatorId: separator.id, t0: span.t0, t1: span.t1 }],
        start: at(span.t0),
        end: at(span.t1),
        outward: [(-dz / length) * sign, (dx / length) * sign],
        face: span.face,
      },
    ]
  })
  const across = (edge: SeparatorEdge, [x, z]: Point) =>
    Math.abs((x - edge.start[0]) * edge.outward[0] + (z - edge.start[1]) * edge.outward[1])
  const joins = (a: SeparatorEdge, b: SeparatorEdge) =>
    a.outward[0] * b.outward[0] + a.outward[1] * b.outward[1] > 1 - 1e-4 &&
    across(a, b.start) < EDGE_IN_LINE &&
    across(a, b.end) < EDGE_IN_LINE &&
    [a.start, a.end].some((p) =>
      [b.start, b.end].some((q) => Math.hypot(p[0] - q[0], p[1] - q[1]) <= SEPARATOR_JOIN_REACH),
    )
  let groups: SeparatorEdge[][] = []
  for (const piece of pieces) {
    const touching = groups.filter((group) => group.some((other) => joins(piece, other)))
    groups = [...groups.filter((group) => !touching.includes(group)), [piece, ...touching.flat()]]
  }
  return groups.flatMap((group): SeparatorEdge[] => {
    const { outward, face } = group[0]!
    const dir: Point = [outward[1], -outward[0]]
    const along = ([x, z]: Point) => x * dir[0] + z * dir[1]
    const ends = group
      .flatMap((piece) => [piece.start, piece.end])
      .sort((p, q) => along(p) - along(q))
    const start = ends[0]!
    const end = ends.at(-1)!
    if (Math.hypot(end[0] - start[0], end[1] - start[1]) < SEPARATOR_EDGE_MIN_LENGTH) return []
    const middle = (piece: SeparatorEdge) => along(piece.start) + along(piece.end)
    const members = [...group].sort((p, q) => middle(p) - middle(q)).flatMap((p) => p.members)
    return [{ members, start, end, outward, face }]
  })
}

function separatorPushHandle(
  edge: Pick<SeparatorEdge, 'members' | 'start' | 'end'>,
  outward: Point,
  floor: number,
  key: string,
): WallPushHandle {
  const first = edge.members[0]!
  const middle: Point = [(edge.start[0] + edge.end[0]) / 2, (edge.start[1] + edge.end[1]) / 2]
  return {
    key,
    wallId: first.separatorId,
    t0: first.t0,
    t1: first.t1,
    separators: edge.members,
    position: [
      middle[0] + outward[0] * SEPARATOR_ARROW_OFFSET,
      middle[1] + outward[1] * SEPARATOR_ARROW_OFFSET,
    ],
    height: floor + SEPARATOR_ARROW_LIFT,
    outward,
    line: middle[0] * outward[0] + middle[1] * outward[1],
  }
}

/**
 * A selected invisible wall's two side arrows, one off each side, at `floor`:
 * each pushes the whole separator, the ones joined to it following.
 */
export function separatorPushHandles(separator: SeparatorNode, floor = 0): WallPushHandle[] {
  const dx = separator.end[0] - separator.start[0]
  const dz = separator.end[1] - separator.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-6) return []
  const edge = {
    members: [{ separatorId: separator.id, t0: 0, t1: 1 }],
    start: separator.start,
    end: separator.end,
  }
  return (['a', 'b'] as const).map((side) => {
    const sign = side === 'a' ? 1 : -1
    const outward: Point = [(-dz / length) * sign, (dx / length) * sign]
    return separatorPushHandle(edge, outward, floor, `${separator.id}:${side}`)
  })
}

/**
 * Snaps a push the way the wall move always has: the wall's reference line
 * (not the travel) lands on the grid lattice along its normal, so an off-grid
 * wall steps onto grid lines. Free while grid snapping is off.
 */
export function snapPushDistance(line: number, raw: number): number {
  return (
    resolveResizeSnapValue({
      rawValue: line + raw,
      gridSnapEnabled: true,
      gridSnapActive: isGridSnapActive(),
      gridSnapStep: useEditor.getState().gridSnapStep,
      magneticSnapActive: false,
    }) - line
  )
}

/**
 * Moves a room's floor to `elevation`. A room on its own floor has no height
 * of its own: its plate moves, through the room floor construction command the
 * panel and MCP share — upstairs by its thickness; on the ground by its
 * foundation (the slab stays on it), never below on the ground.
 */
export function planRoomElevation(nodes: StructureNodes, zoneId: string, elevation: number) {
  const own = roomOwnPlate(nodes, zoneId)
  if (!own) {
    const stored = elevation - roomFloorElevationOffset(nodes, zoneId)
    return setZoneIntent(nodes, { zoneId, patch: { floor: { elevation: stored } } })
  }
  const patch = upperFloorHeightControl(nodes, own)
    ? footprintHeightPatch(nodes, own, elevation)
    : footprintHeightPatch(
        nodes,
        own,
        elevation - own.thickness - groundFloorConstruction(nodes, own).grade,
      )
  return setRoomFloorConstruction(nodes, { zoneId, slabId: own.id, patch })
}

/** The stretch cut out of its wall, and the level read with it so: once for a drag. */
type CutSpan = { nodes: Nodes; key: string; level: WallLevel; target: WallNode; scratch: Nodes }
let cut: CutSpan | null = null

function cutSpan(nodes: Nodes, span: WallPushSpan, wall: WallNode): CutSpan {
  const key = `${span.wallId}:${span.t0}:${span.t1}`
  if (cut?.nodes === nodes && cut.key === key) return cut
  let scratch: Nodes = nodes
  let targetId: string = wall.id
  const length = getWallCurveLength(wall)
  // Far end first: the original id keeps the part before each cut, so the piece created by the
  // second cut is exactly [t0, t1].
  for (const t of [span.t1, span.t0]) {
    if (t <= WHOLE || t >= 1 - WHOLE) continue
    const divided = scratch
    const { changes } = withPlannedIds(divided, () =>
      planWallDivision(divided as Record<AnyNodeId, AnyNode>, wall.id, t * length, () =>
        generateId('wall'),
      ),
    )
    scratch = applyToScratch(scratch, changes)
    if (t === span.t0) targetId = changes.create[0]!.node.id
  }
  cut = {
    nodes,
    key,
    scratch,
    target: scratch[targetId] as WallNode,
    level: readWallLevel(scratch as Record<AnyNodeId, AnyNode>, wall.parentId),
  }
  return cut
}

let pushedLevel: { nodes: Nodes; level: WallLevel } | null = null
const levelOf = (nodes: Nodes, levelId: string | null): WallLevel => {
  if (pushedLevel?.nodes !== nodes || pushedLevel.level.levelId !== levelId)
    pushedLevel = {
      nodes,
      level: readWallLevel(nodes as Record<AnyNodeId, AnyNode>, levelId),
    }
  return pushedLevel.level
}

const refusedPush = (reason: string): HandleEditPlan => ({
  changes: { create: [], update: [], delete: [] },
  writes: [],
  drafts: [],
  reason,
  refused: true,
})

/**
 * Pushes the room's stretch of a wall `distance` along `outward`: the edit of walls every mover
 * makes (`planWallLines`), so what it meets, carries and is refused for is the same. A partial
 * span is split off at its ends first (hosted openings stay on their pieces) and only that piece
 * moves, bridged back to the rest. An edge of invisible walls moves as one line
 * (`translateSeparators`).
 */
export function planRoomPush(
  nodes: Nodes,
  span: WallPushSpan,
  outward: Point,
  distance: number,
): HandleEditPlan {
  const wall = nodes[span.wallId]
  if (Math.abs(distance) < 1e-6) return wordedWallEdit(noWallEdit(null))
  const level = levelOf(nodes, wall?.parentId ?? null)
  if (span.separators?.length) {
    const { changes, conflicts } = translateSeparators(nodes, {
      spans: span.separators,
      offset: [outward[0] * distance, outward[1] * distance],
      mintId: generateId,
    })
    if (conflicts?.length) return refusedPush(conflicts[0]!.message)
    return wordedWallEdit(wallEdit(level, structureChangeBatch(changes), {}))
  }
  if (!isNativeWall(wall)) throw Error('Select a wall.')
  const shift = ([x, z]: Point): Point => [x + outward[0] * distance, z + outward[1] * distance]
  const moved = (target: WallNode) =>
    new Map([[target.id as string, { start: shift(target.start), end: shift(target.end) }]])
  if (span.t0 <= WHOLE && span.t1 >= 1 - WHOLE) {
    const { changes, stuck } = planWallLines(level, moved(wall))
    return wordedWallEdit(wallEdit(level, changes, { stuck }))
  }
  let piece: CutSpan
  try {
    piece = cutSpan(nodes, span, wall)
  } catch (error) {
    return refusedPush(error instanceof Error ? error.message : String(error))
  }
  const { changes, stuck } = planWallLines(piece.level, moved(piece.target))
  const after = diffStructure(nodes, applyToScratch(piece.scratch, changes))
  return wordedWallEdit(wallEdit(level, structureChangeBatch(after), { stuck }))
}

let previewIds: string[] = []
/** The push on screen: what a release writes, as long as the scene makes the same of it. */
let pushShown: { nodes: Nodes; plan: ShownPlan } | null = null

/** In one word to all who draw: each hears of a step once, not once for every node of it. */
function showPush(writes: HandleEditPlan['writes']) {
  const last = previewIds
  previewIds = writes.map(([id]) => id)
  if (last.length || writes.length)
    useLiveNodeOverrides.setState(({ overrides }) => {
      const next = new Map(overrides)
      for (const id of last) next.delete(id)
      for (const [id, data] of writes) next.set(id, { ...next.get(id), ...data })
      return { overrides: next, added: new Map(Object.entries(addedDrafts() ?? {})) }
    })
  for (const id of new Set([...last, ...previewIds])) useScene.getState().markDirty(id as AnyNodeId)
}

/**
 * Shows the push live, as every other edit of walls is shown: what it makes of the nodes there,
 * rooms on every storey included, rides `useLiveNodeOverrides` (renderers merge it), and what it
 * would add is drafted beside them, with what a person is told of it.
 */
export function previewRoomPush(
  span: WallPushSpan,
  outward: Point,
  distance: number,
): { refused: boolean; asks: boolean; message?: string } {
  const nodes = useScene.getState().nodes
  const edit = planRoomPush(nodes, span, outward, distance)
  pushShown = { nodes, plan: shownAs(edit, nodes) }
  const refused = !!edit.refused
  const message = [edit.reason, edit.notice].filter(Boolean).join('\n') || undefined
  const { writes, drafts } = refused ? { writes: [], drafts: [] } : drawnEdit(edit, nodes)
  useHandleReadout.setState({ nodeId: span.wallId as AnyNodeId, items: [], drafts, edit })
  showPush(writes)
  return { refused, asks: !!edit.notice, message }
}

/** Whether the push on screen is still what the scene makes of it. */
function pushHolds(span: WallPushSpan, outward: Point, distance: number): boolean {
  const nodes = useScene.getState().nodes
  if (!pushShown || pushShown.nodes === nodes) return true
  return shownAs(planRoomPush(nodes, span, outward, distance), nodes).key === pushShown.plan.key
}

export function endRoomPushPreview() {
  if (pushShown) clearHandleReadout()
  showPush([])
  pushShown = null
  cut = null
  pushedLevel = null
}

/**
 * Commits a push as one undo step, or says why it is not written: it cannot be, or it takes a room
 * away and nobody has seen that yet (`acceptEdit`, which calls `answered`).
 */
export function commitRoomPush(
  span: WallPushSpan,
  outward: Point,
  distance: number,
  answered?: () => void,
): { ok: true } | { ok: false; reason: string } {
  const { nodes } = useScene.getState()
  const edit = planRoomPush(nodes, span, outward, distance)
  const shown = pushShown?.plan.key
  endRoomPushPreview()
  const write = () => {
    const { create, update, delete: gone } = edit.changes
    if (create.length || update.length || gone.length)
      createSceneApi(useScene).applyChanges!({ create, update, delete: gone })
  }
  return acceptEdit(edit, nodes, write, { shown, answered })
    ? { ok: true }
    : { ok: false, reason: editWords(edit) ?? '' }
}

/** Commits a floor elevation as one undo step. */
/**
 * The floor heights a mezzanine may take (core refuses the rest): above its own
 * plate thickness and under what is over the room it is in. Null for other rooms.
 */
export function mezzanineElevationBounds(
  nodes: Nodes,
  zoneId: string,
): { min: number; max: number } | null {
  const zone = nodeAt(nodes, zoneId, 'zone')
  if (zone?.floor?.support !== 'open') return null
  const thickness = zone.floor.thickness ?? 0.2
  return {
    min: Math.round((thickness + 0.01) * 100) / 100,
    max: mezzanineMaxElevation(nodes, zone),
  }
}

/**
 * The floor heights an own-floor room's handle may take: core's plate minimum
 * (sunken ground floors are allowed; upstairs the underside stays fixed), up
 * to 0.5 m under the storey top. Null for other rooms.
 */
export function ownFloorElevationBounds(
  nodes: Nodes,
  zoneId: string,
): { min: number; max: number } | null {
  const own = roomOwnPlate(nodes, zoneId)
  if (!own) return null
  const level = nodeAt(nodes, own.parentId, 'level')
  const max = level ? getStoredLevelHeight(level) - 0.5 : 3
  // On the ground the handle moves the foundation (0 up to the panel's limit)
  // under the slab; upstairs it moves the top from its resting minimum.
  const upper = upperFloorHeightControl(nodes, own)
  const offset = upper
    ? own.elevation - footprintHeightValue(nodes, own)
    : groundFloorConstruction(nodes, own).grade + own.thickness
  return {
    min: upper ? Math.min(own.elevation, floorPlateGestureMinimum(nodes, own)) : offset,
    max: Math.max(own.elevation, offset + max),
  }
}

/** One push arrow per edge of a mezzanine's outline, just outside the edge at plate height. */
export type MezzanineEdgeHandle = {
  key: string
  edgeIndex: number
  position: Point
  outward: Point
  /** The edge's offset along `outward`, so a push lands the edge on the grid. */
  line: number
  height: number
}

/** How far outside its edge (m) a mezzanine push arrow sits. */
const MEZZANINE_ARROW_OFFSET = 0.3

export function mezzanineEdgeHandles(nodes: Nodes, zoneId: string): MezzanineEdgeHandle[] {
  const zone = nodeAt(nodes, zoneId, 'zone')
  if (zone?.floor?.support !== 'open') return []
  const polygon = zone.polygon
  // Core's outward normal for an edge: the polygon's winding decides the side.
  let signed = 0
  for (const [i, p] of polygon.entries()) {
    const q = polygon[(i + 1) % polygon.length]!
    signed += p[0] * q[1] - q[0] * p[1]
  }
  const winding = Math.sign(signed)
  const height = zone.floor.elevation ?? 0
  return polygon.flatMap((start, edgeIndex) => {
    const end = polygon[(edgeIndex + 1) % polygon.length]!
    const dx = end[0] - start[0]
    const dz = end[1] - start[1]
    const length = Math.hypot(dx, dz)
    if (length < 0.2) return []
    const outward: Point = [(winding * dz) / length, (-winding * dx) / length]
    const mid: Point = [(start[0] + end[0]) / 2, (start[1] + end[1]) / 2]
    return [
      {
        key: `${zoneId}:${edgeIndex}`,
        edgeIndex,
        position: [
          mid[0] + outward[0] * MEZZANINE_ARROW_OFFSET,
          mid[1] + outward[1] * MEZZANINE_ARROW_OFFSET,
        ],
        outward,
        line: start[0] * outward[0] + start[1] * outward[1],
        height,
      },
    ]
  })
}

/** Core's plan for pushing a mezzanine edge `distance` m outward (negative pulls it in). */
export function planMezzanineEdge(
  nodes: StructureNodes,
  zoneId: string,
  edgeIndex: number,
  distance: number,
) {
  return setZoneEdges(nodes, { zoneId, edgeIndex, distance })
}

/**
 * A mezzanine edge drag: the outline follows the arrow, grid-snapped by where
 * the edge lands; a refused outline turns red with its label and release
 * writes nothing. A valid release is one undo step.
 */
export function runMezzanineEdgeDrag({
  press,
  view,
  handle,
  zoneId,
  levelId,
  from,
  along,
}: HandlePress & {
  handle: MezzanineEdgeHandle
  zoneId: string
  levelId: string
  from: number
  along: (clientX: number, clientY: number) => number | null
}) {
  const zone = nodeAt(useScene.getState().nodes, zoneId, 'zone')
  if (!zone) return null
  const rest = zone.polygon.map(([x, z]) => [x, z] as Point)
  let distance = 0
  let valid = true
  let outline = rest
  const publish = (message?: string) =>
    useRoomHandleDrag.setState({
      drag: {
        kind: 'mezzanine-edge',
        zoneId,
        levelId,
        elevation: handle.height,
        outline,
        anchor: handle.position,
        outward: handle.outward,
        distance,
        dimensions: mezzanineEdgeDimensions({
          rest,
          outline,
          edgeIndex: handle.edgeIndex,
          outward: handle.outward,
          distance,
          elevation: handle.height,
        }),
        message,
      },
    })
  publish()
  return runRoomHandleDrag({
    press,
    view,
    label: MEZZANINE_EDGE_DRAG_LABEL,
    nodeId: zoneId,
    zoneId,
    levelId,
    requires: [zoneId],
    sample: (x, y) => {
      const at = along(x, y)
      return at === null ? null : snapPushDistance(handle.line, at - from)
    },
    onValue: (next) => {
      if (Math.abs(next - distance) < 1e-6) return
      distance = next
      sfxEmitter.emit('sfx:grid-snap')
      const plan = planMezzanineEdge(useScene.getState().nodes, zoneId, handle.edgeIndex, distance)
      const conflict = plan.conflicts?.[0]
      valid = !conflict
      const update = plan.changes.find((change) => change.op === 'update')
      const polygon =
        update?.op === 'update' ? (update.data as { polygon?: Point[] }).polygon : undefined
      outline = polygon ?? pushedOutline(rest, handle.edgeIndex, handle.outward, distance)
      publish(
        conflict
          ? (mezzanineConflictMessage(conflict.code) ?? MEZZANINE_FAILED_MESSAGE)
          : undefined,
      )
    },
    onCommit: () => {
      if (!valid || Math.abs(distance) < 1e-6) return
      applyRoomPlan(
        planMezzanineEdge(useScene.getState().nodes, zoneId, handle.edgeIndex, distance),
      )
    },
    onCancel: () => {},
  })
}

/** The outline with one edge moved along its outward normal (the refused preview). */
function pushedOutline(polygon: Point[], edgeIndex: number, outward: Point, distance: number) {
  const next = polygon.map(([x, z]) => [x, z] as Point)
  for (const index of [edgeIndex, (edgeIndex + 1) % next.length]) {
    const [x, z] = next[index]!
    next[index] = [x + outward[0] * distance, z + outward[1] * distance]
  }
  return next
}

export function commitRoomElevation(zoneId: string, elevation: number) {
  return applyRoomPlan(planRoomElevation(useScene.getState().nodes, zoneId, elevation))
}

// ── Drag ownership ────────────────────────────────────────────────────────────

type ActiveDrag = {
  label: string
  nodeId: string
  zoneId?: string
  levelId: string
  /** Every node the drag depends on; losing one cancels it. */
  requires: string[]
  cancel: () => void
}

let active: ActiveDrag | null = null

/** The drag in flight, for the gesture owner's lifecycle checks. */
export function getActiveRoomHandleDrag() {
  return active
}

/** Cancels the drag in flight (previews cleared, scope released). Idempotent. */
export function cancelRoomHandleDrag() {
  active?.cancel()
}

/** Where a handle was pressed, and in which view. */
export type HandlePress = { press: PressEvent; view: string }

/**
 * Runs one handle drag as a held press, independent of the handle's own mount
 * (handles hide while any scope is active). `sample` maps a pointer to the
 * drag's value (`spatial.sample` a controller ray, for a spatial pointer): a
 * distance or a height, or a plan point for an end dragged across the floor;
 * `free` while Alt is down. The release commits what was last shown.
 */
export function runRoomHandleDrag<T = number>({
  press,
  view,
  label,
  nodeId,
  zoneId,
  levelId,
  requires,
  sample,
  spatial,
  onValue,
  holds,
  onCommit,
  onCancel,
}: HandlePress & {
  label: string
  nodeId: string
  zoneId?: string
  levelId: string
  requires: string[]
  sample: (clientX: number, clientY: number, free: boolean) => T | null
  spatial?: { pointerId: SpatialPointerId; sample: (ray: Ray, free: boolean) => T | null }
  onValue: (value: T, free: boolean) => void
  /** Whether a release may write what is on screen; shown anew otherwise, and kept in hand. */
  holds?: () => boolean
  onCommit: () => void
  onCancel: () => void
}) {
  if (isSceneTaken(press)) return null
  active?.cancel()
  document.body.style.cursor = 'grabbing'
  sfxEmitter.emit('sfx:item-pick')
  const show = (value: T | null) => {
    // Its label is a page of its own inside the scene: both are drawn with the step, not after it.
    if (value !== null) flushSync(() => flushScene(() => onValue(value, held.alt)))
  }
  const cleanup = () => {
    if (document.body.style.cursor === 'grabbing') document.body.style.cursor = ''
    useRoomHandleDrag.setState({ drag: null })
    if (active === controller) active = null
  }
  const held = holdPress({
    kind: 'room-handle-drag',
    press,
    view,
    scope: { kind: 'handle-drag', nodeId, handle: label },
    stale: () => {
      const nodes = useScene.getState().nodes
      return requires.some((id) => !nodes[id as AnyNodeId])
    },
    everyFrame: true,
    spatial: spatial && {
      pointerId: spatial.pointerId,
      onMove: (ray) => show(spatial.sample(ray, held.alt)),
    },
    onMove: (event) => show(sample(event.clientX, event.clientY, held.alt)),
    onRelease: () => {
      if (holds && !holds()) return 'carry'
      sfxEmitter.emit('sfx:item-place')
      try {
        onCommit()
      } finally {
        cleanup()
      }
    },
    onCancel: () => {
      try {
        onCancel()
      } finally {
        cleanup()
      }
    },
  })
  const controller: ActiveDrag = {
    label,
    nodeId,
    zoneId,
    levelId,
    requires,
    cancel: () => held.cancel(),
  }
  active = controller
  return controller
}

/**
 * The one push/pull drag behind every wall arrow. `along` measures the pointer
 * along `handle.outward` (level plan metres) and `from` is where the press
 * landed on that axis. The push previews live — the wall, its neighbours and
 * the room surfaces through overrides, created pieces as drafts — and release
 * commits it through `commitRoomPush` (core `planWallLines`) as one undo
 * step: the whole wall with its neighbours for a `[0, 1]` span, else the span
 * split off and moved alone.
 */
export function runWallPushDrag({
  press,
  view,
  handle,
  levelId,
  zoneId,
  from,
  along,
  spatial,
}: HandlePress & {
  handle: WallPushHandle
  levelId: string
  /** The room whose arrow this is: the drag cancels if the room goes. */
  zoneId?: string
  from: number
  along: (clientX: number, clientY: number) => number | null
  spatial?: { pointerId: SpatialPointerId; along: (ray: Ray) => number | null }
}) {
  const nodes = useScene.getState().nodes
  const boundary = nodes[handle.wallId as AnyNodeId]
  // An edge of invisible walls is measured, and lines up, as the one line it moves as.
  const edge = handle.separators?.length ? separatorEdgeLine(nodes, handle.separators) : null
  const wall = edge ?? (isNativeWall(boundary) ? boundary : null)
  if (!wall) return null
  const base = isNativeWall(wall)
    ? getWallBaseElevationForNodes(wall, nodes)
    : handle.height - SEPARATOR_ARROW_LIFT
  const rooms = pushDimensionRooms(nodes, levelId, handle, base)
  const levelWalls = Object.values(nodes).filter(
    (node): node is WallNode => isNativeWall(node) && node.parentId === levelId,
  )
  const moving = new Set([handle.wallId, ...(handle.separators ?? []).map((s) => s.separatorId)])
  let distance = 0
  let blocked = false
  let message: string | undefined
  const publish = () =>
    useRoomHandleDrag.setState({
      drag: {
        kind: 'push',
        zoneId,
        levelId,
        wallId: handle.wallId,
        anchor: handle.position,
        height: handle.height,
        outward: handle.outward,
        distance,
        dimensions: wallPushDimensions({
          rooms,
          wall,
          outward: handle.outward,
          distance,
          resolve: livePreviewNode,
        }),
        message,
        refused: blocked,
      },
    })
  // The pushed wall lines up with the parallel walls on its level
  // (`wall-parallel-snap`) before the grid; Alt pushes it free. Invisible walls
  // line up with the walls and with the level's other invisible walls.
  const lineUpTargets = isNativeWall(wall)
    ? wallParallelTargets(wall, handle.outward, levelWalls)
    : wallParallelTargets(separatorWallLine(wall), handle.outward, [
        ...levelWalls,
        ...levelSeparatorLines(nodes, levelId, moving),
      ])
  let lineUp: WallParallelTarget | null = null
  const stopLineUp = () => {
    if (lineUp) publishWallParallelGuide(null)
    lineUp = null
  }
  const toDistance = (at: number | null, altKey: boolean) => {
    if (at === null) return null
    const raw = at - from
    const next = isWallRunFree({ altKey })
      ? null
      : nearestWallParallelTarget(lineUpTargets, handle.line + raw)
    if (next !== lineUp) publishWallParallelGuide(next)
    lineUp = next
    if (next) return next.position - handle.line
    return isWallRunFree({ altKey }) ? raw : snapPushDistance(handle.line, raw)
  }
  const show = () => {
    ;({ refused: blocked, message } = previewRoomPush(handle, handle.outward, distance))
    publish()
  }
  publish()
  return runRoomHandleDrag({
    press,
    view,
    label: WALL_PUSH_DRAG_LABEL,
    nodeId: handle.wallId,
    zoneId,
    levelId,
    requires: zoneId ? [zoneId, ...moving] : [...moving],
    sample: (x, y, free) => toDistance(along(x, y), free),
    spatial: spatial && {
      pointerId: spatial.pointerId,
      sample: (ray, free) => toDistance(spatial.along(ray), free),
    },
    onValue: (next) => {
      if (Math.abs(next - distance) < 1e-6) return
      distance = next
      sfxEmitter.emit('sfx:grid-snap')
      show()
    },
    // Someone else's edit made it another push than the one on screen: that one is shown first.
    holds: () => {
      if (blocked || pushHolds(handle, handle.outward, distance)) return true
      show()
      return false
    },
    onCommit: () => {
      stopLineUp()
      if (blocked) endRoomPushPreview()
      else commitOrSay(() => commitRoomPush(handle, handle.outward, distance))
    },
    onCancel: () => {
      stopLineUp()
      endRoomPushPreview()
    },
  })
}

/**
 * The rooms either side of a pushed stretch, for its live dimensions, each at
 * its own floor height (a room with no zone of its own at the wall's base).
 */
function pushDimensionRooms(nodes: Nodes, levelId: string, span: WallPushSpan, base: number) {
  const index = getRoomSelectionIndex(levelId)
  const records = index.update(nodes)
  const topology = index.topology.getLevelTopology(levelId)
  const elevationOf = (roomId: string) => {
    const zoneId = records.find((record) => record.id === roomId)?.zoneId
    return zoneId ? roomFloorElevation(nodes, zoneId) : base
  }
  const edge = span.separators?.length ? separatorEdgeLine(nodes, span.separators) : null
  return edge && span.separators
    ? separatorEdgeDimensionRooms(
        topology?.rooms ?? [],
        { line: edge, separators: span.separators },
        (id) => nodes[id],
        elevationOf,
      )
    : wallPushDimensionRooms(topology?.rooms ?? [], span, elevationOf)
}

/**
 * The one line an edge of invisible walls pushes as: its first separator,
 * running from the edge's first end to its last.
 */
function separatorEdgeLine(nodes: Nodes, spans: readonly SeparatorSpan[]): SeparatorNode | null {
  const first = nodes[spans[0]?.separatorId as AnyNodeId]
  if (first?.type !== 'separator') return null
  const dx = first.end[0] - first.start[0]
  const dz = first.end[1] - first.start[1]
  const length = Math.hypot(dx, dz)
  if (length < 1e-6) return null
  const along = ([x, z]: Point) =>
    ((x - first.start[0]) * dx + (z - first.start[1]) * dz) / (length * length)
  let lo = Number.POSITIVE_INFINITY
  let hi = Number.NEGATIVE_INFINITY
  for (const span of spans) {
    const separator = nodes[span.separatorId as AnyNodeId]
    if (separator?.type !== 'separator') return null
    for (const t of [span.t0, span.t1]) {
      const u = along([
        separator.start[0] + (separator.end[0] - separator.start[0]) * t,
        separator.start[1] + (separator.end[1] - separator.start[1]) * t,
      ])
      lo = Math.min(lo, u)
      hi = Math.max(hi, u)
    }
  }
  const at = (u: number): Point => [first.start[0] + dx * u, first.start[1] + dz * u]
  return { ...first, start: at(lo), end: at(hi) }
}

/**
 * A selected wall's temporary dimensions as the scene stands: the room widths
 * its push shows, before any push, plus the outside size for an exterior wall.
 */
export function selectedWallDimensions(
  nodes: Nodes,
  wall: WallNode,
  faces: WallDimensionFaces,
): WallSelectionDimension[] {
  const levelId = wall.parentId
  if (!levelId) return []
  const base = getWallBaseElevationForNodes(wall, nodes)
  const walls = Object.values(nodes).filter(
    (node): node is WallNode => isNativeWall(node) && node.parentId === levelId,
  )
  return wallSelectionDimensions({
    rooms: pushDimensionRooms(nodes, levelId, { wallId: wall.id, t0: 0, t1: 1 }, base),
    wall,
    walls,
    faces,
    resolve: (id) => nodes[id],
    baseElevation: base,
  })
}

type MeasuredGroup = { key: string; nodes: Nodes; measured: ReturnType<typeof measureWalls> }
let measuredGroup: MeasuredGroup | null = null

const measureWalls = (nodes: Nodes, wallIds: readonly string[], levelId: string) =>
  wallIds.flatMap((id) => {
    const wall = nodes[id]
    if (!isNativeWall(wall)) return []
    const { x, y } = getWallCurveFrameAt(wall, 0.5).normal
    const base = getWallBaseElevationForNodes(wall, nodes)
    const span = { wallId: wall.id, t0: 0, t1: 1 }
    return [
      {
        wall,
        normal: [x, y] as Point,
        rooms: pushDimensionRooms(nodes, levelId, span, base),
      },
    ]
  })

/**
 * The room widths of walls carried together by `drag`, as each one's own push shows them. Read
 * from the live preview, so shown after it.
 */
export function showWallGroupDimensions(
  wallIds: readonly string[],
  levelId: string,
  drag: Point,
): void {
  const key = wallIds.join()
  const { nodes } = useScene.getState()
  if (measuredGroup?.key !== key || measuredGroup.nodes !== nodes)
    measuredGroup = { key, nodes, measured: measureWalls(nodes, wallIds, levelId) }
  const dimensions: RoomDimension[] = []
  // Two moved walls across one room both measure it: the width shows once.
  for (const { wall, normal, rooms } of measuredGroup.measured)
    for (const dimension of wallPushDimensions({
      rooms,
      wall,
      outward: normal,
      distance: drag[0] * normal[0] + drag[1] * normal[1],
      resolve: livePreviewNode,
    }))
      if (!dimensions.some((other) => sameRoomDimension(other, dimension)))
        dimensions.push({ ...dimension, key: `${wall.id}:${dimension.key}` })
  useRoomHandleDrag.setState({ drag: { kind: 'wall-group-push', levelId, dimensions } })
}

export function endWallGroupDimensions(): void {
  if (!measuredGroup) return
  measuredGroup = null
  if (useRoomHandleDrag.getState().drag?.kind === 'wall-group-push')
    useRoomHandleDrag.setState({ drag: null })
}

/** A node as the push preview draws it: the scene's, with its live override merged. */
function livePreviewNode(id: string): AnyNode | undefined {
  const node = useScene.getState().nodes[id as AnyNodeId]
  const override = useLiveNodeOverrides.getState().overrides.get(id)
  return node && override ? nodeWith(node, override) : node
}

/** Plan point on the wall at `t` — exported for tests. */
export function wallPointAt(wall: WallNode, t: number): Point {
  const frame = getWallCurveFrameAt(wall, t)
  return [frame.point.x, frame.point.y]
}

type PlanPress = PressEvent & { clientX: number; clientY: number }

type PlanPointer = (clientX: number, clientY: number) => readonly [number, number] | null

/** The pointer's plan position measured along an arrow's outward normal from its spot. */
function planAlong(position: Point, outward: Point, toPlan: PlanPointer) {
  return (x: number, y: number) => {
    const point = toPlan(x, y)
    return point
      ? (point[0] - position[0]) * outward[0] + (point[1] - position[1]) * outward[1]
      : null
  }
}

/**
 * A floor-plan wall arrow: the 3D arrow's handle (`wallPushHandles`, or a
 * selected invisible wall's `separatorPushHandles`), drag (`runWallPushDrag`)
 * and commit, with the pointer read in plan coordinates.
 */
export function runFloorplanWallPush(
  payload: unknown,
  press: PlanPress,
  toPlan: PlanPointer = clientToPlan,
) {
  const { wallId, side } = (payload ?? {}) as Partial<WallPushArrowPayload>
  const nodes = useScene.getState().nodes
  const wall = wallId ? nodes[wallId as AnyNodeId] : undefined
  if ((!isNativeWall(wall) && wall?.type !== 'separator') || !wall.parentId) return null
  const handles = isNativeWall(wall)
    ? wallPushHandles(wall, nodes)
    : separatorPushHandles(wall, separatorFloorElevation(nodes, wall.id))
  const handle = handles.find((h) => h.key === `${wall.id}:${side}`)
  if (!handle) return null
  return runFloorplanRoomPush({ handle, levelId: wall.parentId, press, toPlan })
}

/**
 * A floor-plan room arrow (one per boundary span, `roomPushHandles`): the 3D
 * room arrow's drag and commit — one undo step, the live preview through the
 * same overrides and drafts — with the pointer read in plan coordinates.
 */
export function runFloorplanRoomPush({
  handle,
  levelId,
  zoneId,
  press,
  toPlan = clientToPlan,
}: {
  handle: WallPushHandle
  levelId: string
  zoneId?: string
  press: PlanPress
  toPlan?: PlanPointer
}) {
  const along = planAlong(handle.position, handle.outward, toPlan)
  const from = along(press.clientX, press.clientY)
  if (from === null) return null
  return runWallPushDrag({ press, view: VIEW_2D, handle, levelId, zoneId, from, along })
}

/** A floor-plan mezzanine edge arrow: the 3D edge drag with the pointer read in plan coordinates. */
export function runFloorplanMezzanineEdge({
  handle,
  levelId,
  zoneId,
  press,
  toPlan = clientToPlan,
}: {
  handle: MezzanineEdgeHandle
  levelId: string
  zoneId: string
  press: PlanPress
  toPlan?: PlanPointer
}) {
  const along = planAlong(handle.position, handle.outward, toPlan)
  const from = along(press.clientX, press.clientY)
  if (from === null) return null
  return runMezzanineEdgeDrag({ press, view: VIEW_2D, handle, zoneId, levelId, from, along })
}
