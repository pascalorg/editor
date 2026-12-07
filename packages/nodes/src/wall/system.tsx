'use client'

import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  floorRoomFaces,
  type LevelNode,
  queryNodes,
  roomPolygonKey,
  type SeparatorNode,
  type SlabNode,
  spatialGridManager,
  useLiveNodeOverrides,
  useLiveTerrain,
  useLiveTransforms,
  useScene,
  type WallNode,
  type WallSlabSupport,
  type ZoneNode,
} from '@pascal-app/core'
import { pendingSceneWork, timeSpan, WallCutout, WallSystem } from '@pascal-app/viewer'
import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useSyncExternalStore } from 'react'
import { curtainWallGeometryAdapter } from './curtain-wall-adapter'
import { getWallMaterialsResolver, subscribeWallMaterialsResolver } from './materials-resolver'
import { withRailingWalls } from './railing-wall-adapter'
import {
  buildWallTreatmentLevelData,
  clearWallTreatmentMiterCache,
  sameTreatmentWalls,
  treatmentProudKeys,
  useWallTreatmentLevelData,
} from './treatment-level-data'
import { wallTreatmentProudOffsets } from './treatments'
import { WallBatchSystem } from './wall-batch-system'

type SupportNode = SlabNode | ZoneNode | SeparatorNode
type Box2D = { minX: number; minZ: number; maxX: number; maxZ: number }
type FloorRoomFace = ReturnType<typeof floorRoomFaces>[number]
type DirtySupportScope = {
  boxes: Box2D[]
  wallIds: Set<string>
}

const SUPPORT_CHANGE_PADDING = 1.0

function sameAncestorSupport(a: readonly AnyNode[], b: readonly AnyNode[]): boolean {
  if (a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) {
    const x = a[i]!
    const y = b[i]!
    if (x === y) continue
    if (x.id !== y.id || x.type !== y.type || x.parentId !== y.parentId) return false
    if (x.type === 'level') {
      const ly = y as LevelNode
      if (x.level !== ly.level || x.height !== ly.height || x.baseElevation !== ly.baseElevation)
        return false
    } else if (x.type === 'building') {
      const by = y as BuildingNode
      if (
        x.position[0] !== by.position[0] ||
        x.position[1] !== by.position[1] ||
        x.position[2] !== by.position[2] ||
        x.rotation[0] !== by.rotation[0] ||
        x.rotation[1] !== by.rotation[1] ||
        x.rotation[2] !== by.rotation[2]
      )
        return false
    } else {
      return false
    }
  }
  return true
}

function wallBox(wall: WallNode): Box2D {
  const pad = Math.abs(wall.curveOffset ?? 0) + (wall.thickness ?? 0.2) + 0.05
  return {
    minX: Math.min(wall.start[0], wall.end[0]) - pad,
    maxX: Math.max(wall.start[0], wall.end[0]) + pad,
    minZ: Math.min(wall.start[1], wall.end[1]) - pad,
    maxZ: Math.max(wall.start[1], wall.end[1]) + pad,
  }
}

function boxesOverlap(a: Box2D, b: Box2D): boolean {
  return a.minX <= b.maxX && a.maxX >= b.minX && a.minZ <= b.maxZ && a.maxZ >= b.minZ
}

function addPointToBox(box: Box2D | null, x: number, z: number): Box2D {
  if (!box) return { minX: x, maxX: x, minZ: z, maxZ: z }
  if (x < box.minX) box.minX = x
  if (x > box.maxX) box.maxX = x
  if (z < box.minZ) box.minZ = z
  if (z > box.maxZ) box.maxZ = z
  return box
}

function padBox(box: Box2D, padding: number): Box2D {
  return {
    minX: box.minX - padding,
    maxX: box.maxX + padding,
    minZ: box.minZ - padding,
    maxZ: box.maxZ + padding,
  }
}

function ringBox(ring: ReadonlyArray<readonly [number, number]>): Box2D | null {
  let box: Box2D | null = null
  for (let i = 0; i < ring.length; i++) {
    const p = ring[i]!
    box = addPointToBox(box, p[0], p[1])
  }
  return box
}

function edgeKey(ax: number, az: number, bx: number, bz: number): string {
  return ax < bx || (ax === bx && az <= bz) ? `${ax},${az}:${bx},${bz}` : `${bx},${bz}:${ax},${az}`
}

/**
 * Bounding box of edges that differ between two rings (symmetric difference of boundary edges).
 * Any point outside this box lies in the unbounded component of the symmetric difference and
 * keeps identical inside/outside classification in both rings.
 */
function ringsEdgeDiffBox(
  prevRings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
  nextRings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
): Box2D | null {
  const counts = new Map<
    string,
    { count: number; ax: number; az: number; bx: number; bz: number }
  >()
  const addRings = (
    rings: ReadonlyArray<ReadonlyArray<readonly [number, number]>>,
    delta: number,
  ) => {
    for (const ring of rings) {
      const n = ring.length
      if (n < 2) continue
      for (let i = 0; i < n; i++) {
        const a = ring[i]!
        const b = ring[(i + 1) % n]!
        const key = edgeKey(a[0], a[1], b[0], b[1])
        const entry = counts.get(key)
        if (entry) entry.count += delta
        else counts.set(key, { count: delta, ax: a[0], az: a[1], bx: b[0], bz: b[1] })
      }
    }
  }
  addRings(prevRings, 1)
  addRings(nextRings, -1)
  let box: Box2D | null = null
  for (const entry of counts.values()) {
    if (entry.count === 0) continue
    box = addPointToBox(box, entry.ax, entry.az)
    box = addPointToBox(box, entry.bx, entry.bz)
  }
  return box
}

function sameStringArray(
  a: readonly string[] | undefined,
  b: readonly string[] | undefined,
): boolean {
  if (a === b) return true
  if (!a || !b || a.length !== b.length) return false
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false
  return true
}

function effectiveSupportNode(
  node: SupportNode,
  overrides: ReturnType<typeof useLiveNodeOverrides.getState>['overrides'],
  transforms: ReturnType<typeof useLiveTransforms.getState>['transforms'],
): SupportNode {
  const override = overrides.get(node.id)
  const effective = override ? ({ ...node, ...override } as SupportNode) : node
  const transform = node.type === 'slab' ? transforms.get(node.id) : undefined
  if (!transform || effective.type !== 'slab') return effective
  const [dx, dy, dz] = transform.position
  return {
    ...effective,
    polygon: effective.polygon.map(([x, z]) => [x + dx, z + dz]),
    holes: effective.holes?.map((hole) => hole.map(([x, z]) => [x + dx, z + dz])),
    elevation: (effective.elevation ?? 0.05) + dy,
  }
}

function nodeFullBox(node: SupportNode): Box2D | null {
  if (node.type === 'separator') {
    return {
      minX: Math.min(node.start[0], node.end[0]),
      maxX: Math.max(node.start[0], node.end[0]),
      minZ: Math.min(node.start[1], node.end[1]),
      maxZ: Math.max(node.start[1], node.end[1]),
    }
  }
  return ringBox(node.polygon)
}

function wallBoundaryChanged(prev: WallNode, next: WallNode): boolean {
  return (
    prev.start[0] !== next.start[0] ||
    prev.start[1] !== next.start[1] ||
    prev.end[0] !== next.end[0] ||
    prev.end[1] !== next.end[1] ||
    prev.curveOffset !== next.curveOffset ||
    prev.thickness !== next.thickness ||
    prev.justification !== next.justification ||
    (prev.metadata?.roomBoundary === false) !== (next.metadata?.roomBoundary === false)
  )
}

function separatorBoundaryChanged(prev: SeparatorNode, next: SeparatorNode): boolean {
  return (
    prev.start[0] !== next.start[0] ||
    prev.start[1] !== next.start[1] ||
    prev.end[0] !== next.end[0] ||
    prev.end[1] !== next.end[1] ||
    (prev.metadata?.roomBoundary === false) !== (next.metadata?.roomBoundary === false)
  )
}

function roomFaceSignature(room: FloorRoomFace): string {
  const spans = room.spans
    .map(
      (span) =>
        `${span.boundaryId}:${span.face}:${Math.round(span.t0 * 1e6)}:${Math.round(span.t1 * 1e6)}`,
    )
    .sort()
    .join(',')
  return `${roomPolygonKey(room.referencePolygon, room.holes)}#${spans}`
}

function addRoomBoundaryWalls(room: FloorRoomFace, wallIds: Set<string>): void {
  for (const span of room.spans) wallIds.add(span.boundaryId)
}

/**
 * Returns local dirty regions plus wall IDs of affected room faces, or `null` when the whole
 * level must be recomputed (e.g. a base plate's construction lift or level-wide base-plate mode
 * changed). Room topology edits (walls/separators splitting or merging rooms) and zone/plate edits
 * invalidate every wall bounding the affected room faces, even far outside the edited segment's
 * local box.
 */
function changedSupportScope(
  previous: LevelInputState,
  nextNodes: ReadonlyMap<string, SupportNode>,
  walls: readonly WallNode[],
  separators: readonly SeparatorNode[],
  hasBasePlate: boolean,
  sceneNodes: Readonly<Record<string, AnyNode>>,
): { scope: DirtySupportScope | null; nextRooms: readonly FloorRoomFace[] | null } {
  if (previous.hasBasePlate !== hasBasePlate) return { scope: null, nextRooms: null }

  const prevNodes = previous.supportNodesById
  const prevWallById = previous.wallById
  const boxes: Box2D[] = []
  const roomAffectedBoxes: Box2D[] = []
  let topologyChanged = false

  const push = (box: Box2D | null) => {
    if (box) boxes.push(padBox(box, SUPPORT_CHANGE_PADDING))
  }
  const pushRoomBox = (box: Box2D | null) => {
    if (box) roomAffectedBoxes.push(box)
  }
  const zoneBox = (zid: string): Box2D | null => {
    const candidate = nextNodes.get(zid) ?? prevNodes.get(zid) ?? sceneNodes[zid]
    return candidate?.type === 'zone' ? nodeFullBox(candidate) : null
  }

  for (const [id, prev] of prevNodes) {
    const next = nextNodes.get(id)
    if (next === prev) continue
    if (!next) {
      if (prev.type === 'slab' && prev.plateRole === 'base' && prev.floorHeight !== undefined)
        return { scope: null, nextRooms: null }
      if (prev.type === 'separator') topologyChanged = true
      const box = nodeFullBox(prev)
      push(box)
      pushRoomBox(box)
      if (prev.type === 'slab') {
        for (const zid of prev.zoneIds ?? []) pushRoomBox(zoneBox(zid) ?? box)
      }
      continue
    }
    if (prev.type !== next.type) {
      if (prev.type === 'separator' || next.type === 'separator') topologyChanged = true
      const prevBox = nodeFullBox(prev)
      const nextBox = nodeFullBox(next)
      push(prevBox)
      push(nextBox)
      pushRoomBox(prevBox)
      pushRoomBox(nextBox)
      continue
    }
    if (prev.type === 'separator') {
      const s = next as SeparatorNode
      if (separatorBoundaryChanged(prev, s)) {
        topologyChanged = true
        push(nodeFullBox(prev))
        push(nodeFullBox(s))
      }
      continue
    }
    if (prev.type === 'slab') {
      const s = next as SlabNode
      if (
        (prev.plateRole === 'base' && prev.floorHeight !== undefined) ||
        (s.plateRole === 'base' && s.floorHeight !== undefined)
      ) {
        if (
          prev.plateRole !== s.plateRole ||
          prev.floorHeight !== s.floorHeight ||
          prev.referenceFloorElevation !== s.referenceFloorElevation ||
          prev.elevation !== s.elevation ||
          prev.polygon !== s.polygon ||
          prev.holes !== s.holes ||
          !sameStringArray(prev.zoneIds, s.zoneIds)
        ) {
          return { scope: null, nextRooms: null }
        }
      }
      const metaChanged =
        prev.elevation !== s.elevation ||
        prev.thickness !== s.thickness ||
        prev.plateRole !== s.plateRole ||
        prev.support !== s.support ||
        prev.boundary !== s.boundary ||
        prev.recessed !== s.recessed ||
        prev.autoFromWalls !== s.autoFromWalls
      if (metaChanged) {
        const prevBox = nodeFullBox(prev)
        const nextBox = nodeFullBox(s)
        push(prevBox)
        push(nextBox)
        pushRoomBox(prevBox)
        pushRoomBox(nextBox)
        for (const zid of prev.zoneIds ?? []) pushRoomBox(zoneBox(zid) ?? prevBox)
        for (const zid of s.zoneIds ?? []) pushRoomBox(zoneBox(zid) ?? nextBox)
        continue
      }
      if (!sameStringArray(prev.zoneIds, s.zoneIds)) {
        const prevSet = new Set(prev.zoneIds ?? [])
        const nextSet = new Set(s.zoneIds ?? [])
        for (const zid of prevSet) {
          if (!nextSet.has(zid)) {
            const box = zoneBox(zid) ?? nodeFullBox(prev)
            push(box)
            pushRoomBox(box)
          }
        }
        for (const zid of nextSet) {
          if (!prevSet.has(zid)) {
            const box = zoneBox(zid) ?? nodeFullBox(s)
            push(box)
            pushRoomBox(box)
          }
        }
      }
      if (prev.polygon !== s.polygon || prev.holes !== s.holes) {
        push(
          ringsEdgeDiffBox([prev.polygon, ...(prev.holes ?? [])], [s.polygon, ...(s.holes ?? [])]),
        )
      }
      continue
    }
    // ZoneNode
    const z = next as ZoneNode
    const zoneMetaChanged =
      prev.spaceRole !== z.spaceRole ||
      prev.hasFloor !== z.hasFloor ||
      prev.floor?.elevation !== z.floor?.elevation ||
      prev.floor?.support !== z.floor?.support ||
      prev.floor?.footprint !== z.floor?.footprint
    const zoneGeomChanged = prev.polygon !== z.polygon || prev.holes !== z.holes
    if (zoneMetaChanged || zoneGeomChanged) {
      const prevBox = nodeFullBox(prev)
      const nextBox = nodeFullBox(z)
      pushRoomBox(prevBox)
      pushRoomBox(nextBox)
      if (zoneMetaChanged) {
        push(prevBox)
        push(nextBox)
      } else {
        push(
          ringsEdgeDiffBox([prev.polygon, ...(prev.holes ?? [])], [z.polygon, ...(z.holes ?? [])]),
        )
      }
    }
  }

  for (const [id, next] of nextNodes) {
    if (prevNodes.has(id)) continue
    if (next.type === 'slab' && next.plateRole === 'base' && next.floorHeight !== undefined)
      return { scope: null, nextRooms: null }
    if (next.type === 'separator') topologyChanged = true
    const box = nodeFullBox(next)
    push(box)
    pushRoomBox(box)
    if (next.type === 'slab') {
      for (const zid of next.zoneIds ?? []) pushRoomBox(zoneBox(zid) ?? box)
    }
  }

  // Walls that moved, resized, toggled roomBoundary, or were added/removed can change
  // room topology across the whole room face as well as adjacent rendered slab adoption.
  const currentIds = new Set<string>()
  for (const wall of walls) {
    currentIds.add(wall.id)
    const prev = prevWallById.get(wall.id)
    if (!prev) {
      topologyChanged = true
      push(wallBox(wall))
    } else if (prev !== wall && wallBoundaryChanged(prev, wall)) {
      topologyChanged = true
      push(wallBox(prev))
      push(wallBox(wall))
    }
  }
  for (const [id, prev] of prevWallById) {
    if (!currentIds.has(id)) {
      topologyChanged = true
      push(wallBox(prev))
    }
  }

  // A base plate whose lift is automatic (floorHeight without referenceFloorElevation) derives
  // that lift from room topology, so a topology change can move walls in untouched rooms.
  if (topologyChanged) {
    for (const node of nextNodes.values()) {
      if (
        node.type === 'slab' &&
        node.plateRole === 'base' &&
        node.floorHeight !== undefined &&
        node.referenceFloorElevation === undefined
      ) {
        return { scope: null, nextRooms: null }
      }
    }
  }

  const wallIds = new Set<string>()
  if (!topologyChanged && roomAffectedBoxes.length === 0) {
    return { scope: { boxes, wallIds }, nextRooms: previous.rooms }
  }

  const prevRooms = previous.rooms ?? floorRoomFaces([...previous.walls, ...previous.separators])
  const nextRooms = topologyChanged ? floorRoomFaces([...walls, ...separators]) : prevRooms

  if (topologyChanged) {
    const nextCounts = new Map<string, number>()
    for (const room of nextRooms) {
      const sig = roomFaceSignature(room)
      nextCounts.set(sig, (nextCounts.get(sig) ?? 0) + 1)
    }
    const prevCounts = new Map<string, number>()
    for (const room of prevRooms) {
      const sig = roomFaceSignature(room)
      prevCounts.set(sig, (prevCounts.get(sig) ?? 0) + 1)
      const remaining = nextCounts.get(sig) ?? 0
      if (remaining > 0) nextCounts.set(sig, remaining - 1)
      else addRoomBoundaryWalls(room, wallIds)
    }
    for (const room of nextRooms) {
      const sig = roomFaceSignature(room)
      const remaining = prevCounts.get(sig) ?? 0
      if (remaining > 0) prevCounts.set(sig, remaining - 1)
      else addRoomBoundaryWalls(room, wallIds)
    }
  }

  if (roomAffectedBoxes.length > 0) {
    const roomsToCheck = topologyChanged ? [...prevRooms, ...nextRooms] : prevRooms
    for (const room of roomsToCheck) {
      const rb = ringBox(room.referencePolygon)
      if (rb && roomAffectedBoxes.some((box) => boxesOverlap(rb, box))) {
        addRoomBoundaryWalls(room, wallIds)
      }
    }
  }

  return { scope: { boxes, wallIds }, nextRooms }
}

type LevelInputState = {
  walls: readonly WallNode[]
  wallById: Map<string, WallNode>
  separators: readonly SeparatorNode[]
  hasBasePlate: boolean
  rooms: readonly FloorRoomFace[] | null
  proudKey: string
  supportKey: string
  terrain: object
  ancestors: readonly AnyNode[]
  transforms: readonly unknown[]
  supportInputs: readonly unknown[]
  supportNodesById: Map<string, SupportNode>
  supports: Map<WallNode['id'], WallSlabSupport>
}

const levelInputs = new Map<string, LevelInputState>()
let effectiveWalls = new WeakMap<
  WallNode,
  { override: ReturnType<ReturnType<typeof useLiveNodeOverrides.getState>['get']>; wall: WallNode }
>()

function effectiveWall(wall: WallNode): WallNode {
  const override = useLiveNodeOverrides.getState().get(wall.id)
  if (!override) return wall
  const cached = effectiveWalls.get(wall)
  if (cached?.override === override) return cached.wall
  const effective = { ...wall, ...override } as WallNode
  effectiveWalls.set(wall, { override, wall: effective })
  return effective
}

const pendingTreatment = pendingSceneWork('wall-treatment-levels')
type TreatmentJob = {
  state: LevelInputState
  pendingWalls: Set<WallNode['id']>
  proudOffsets: number[]
}
const treatmentJobs = new Map<string, TreatmentJob>()
// Geometry clears its dirty marks independently, before treatment may finish.
const pendingDirtyWalls = new Set<AnyNodeId>()
let treatmentWorkInputs: readonly unknown[] = []
let treatmentRefresh: Generator<void> | undefined

export function resetWallTreatmentLevels(): void {
  pendingTreatment.set(false)
  treatmentJobs.clear()
  pendingDirtyWalls.clear()
  treatmentWorkInputs = []
  treatmentRefresh = undefined
  levelInputs.clear()
  effectiveWalls = new WeakMap()
  clearWallTreatmentMiterCache()
  useWallTreatmentLevelData.setState({ byLevelId: new Map() })
}

/** Synchronous settlement for headless callers. The viewer advances the same work in slices. */
export function updateWallTreatmentLevels(): void {
  advanceWallTreatmentLevels(Infinity)
}

/** Returns true while treatment data still needs another frame. */
export function advanceWallTreatmentLevels(budgetMs = 4): boolean {
  const startedAt = performance.now()
  const { nodes, dirtyNodes } = useScene.getState()
  const inputs = [
    nodes,
    useLiveNodeOverrides.getState().overrides,
    useLiveTerrain.getState(),
    useLiveTransforms.getState().transforms,
  ]
  const changed = inputs.some((input, index) => input !== treatmentWorkInputs[index])
  if (changed) {
    for (const id of dirtyNodes) if (nodes[id]?.type === 'wall') pendingDirtyWalls.add(id)
    treatmentRefresh = refreshTreatmentJobs()
    treatmentWorkInputs = inputs
    // Keep already-started levels progressing under continuous preview invalidation.
    if (
      useLiveNodeOverrides.getState().overrides.size ||
      useLiveTransforms.getState().transforms.size
    ) {
      while (!treatmentRefresh.next().done) {}
      treatmentRefresh = undefined
    }
  }
  while (treatmentRefresh) {
    if (treatmentRefresh.next().done) treatmentRefresh = undefined
    if (performance.now() - startedAt >= budgetMs) {
      pendingTreatment.set(!!treatmentRefresh || treatmentJobs.size > 0)
      return !!treatmentRefresh || treatmentJobs.size > 0
    }
  }
  // Rotate levels after each support query so a busy level cannot starve its neighbours.
  while (treatmentJobs.size) {
    const [levelId, job] = treatmentJobs.entries().next().value!
    const id = job.pendingWalls.values().next().value
    if (id !== undefined) {
      const wall = job.state.wallById.get(id)!
      job.state.supports.set(
        id,
        spatialGridManager.getSlabSupportForWall(
          levelId,
          wall.start,
          wall.end,
          wall.curveOffset ?? 0,
          wall.thickness,
          wall.supportSlabId,
          undefined,
          wall.supportOffset,
          wall.justification,
        ),
      )
      job.pendingWalls.delete(id)
    }
    treatmentJobs.delete(levelId)
    if (job.pendingWalls.size) treatmentJobs.set(levelId, job)
    else publishTreatmentLevel(levelId, job)
    if (performance.now() - startedAt >= budgetMs) break
  }
  pendingTreatment.set(treatmentJobs.size > 0)
  return treatmentJobs.size > 0
}

function sameInputs(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((input, i) => input === b[i])
}

function* refreshTreatmentJobs(): Generator<void> {
  const { nodes } = useScene.getState()
  const { overrides } = useLiveNodeOverrides.getState()
  const { transforms } = useLiveTransforms.getState()
  const terrain = useLiveTerrain.getState()
  const levels = queryNodes(nodes, { type: 'level' }).filter(
    (node): node is LevelNode => node.type === 'level',
  )
  yield
  const levelIds = new Set(levels.map((level) => level.id as string))
  for (const levelId of new Set([...levelInputs.keys(), ...treatmentJobs.keys()])) {
    if (levelIds.has(levelId)) continue
    treatmentJobs.delete(levelId)
    levelInputs.delete(levelId)
    clearWallTreatmentMiterCache(levelId)
    useWallTreatmentLevelData.getState().removeLevelData(levelId)
  }
  for (const id of pendingDirtyWalls) if (!nodes[id]) pendingDirtyWalls.delete(id)
  const ancestors = queryNodes(nodes, { type: ['site', 'building', 'level'] })
  yield
  for (const level of levels) {
    yield
    const levelId = level.id
    const walls = level.children
      .map((id) => nodes[id])
      .filter((node): node is WallNode => node?.type === 'wall')
      .map(effectiveWall)
    const proudOffsets = walls.flatMap(wallTreatmentProudOffsets)
    const proudKey = treatmentProudKeys(proudOffsets).join(',')
    const currentJob = treatmentJobs.get(levelId)
    const previous = currentJob?.state ?? levelInputs.get(levelId)
    const sameWalls = previous?.proudKey === proudKey && sameTreatmentWalls(previous.walls, walls)
    const supportNodesById = new Map<string, SupportNode>()
    const separators: SeparatorNode[] = []
    let hasBasePlate = false
    const supportInputs: unknown[] = []
    const levelTransforms: unknown[] = []
    for (const id of level.children) {
      const node: AnyNode | undefined = nodes[id]
      if (node && (node.type === 'slab' || node.type === 'zone' || node.type === 'separator')) {
        supportInputs.push(node, overrides.get(id))
        // Slab support reads translation deltas as well as polygon overrides.
        if (node.type === 'slab') levelTransforms.push(id, transforms.get(id))
        const effective = effectiveSupportNode(node, overrides, transforms)
        supportNodesById.set(id, effective)
        if (effective.type === 'separator') separators.push(effective)
        else if (effective.type === 'slab' && effective.plateRole === 'base') hasBasePlate = true
      }
    }
    const sameAncestors =
      previous !== undefined && sameAncestorSupport(previous.ancestors, ancestors)
    const sameSupportInputs =
      previous !== undefined && sameInputs(previous.supportInputs, supportInputs)
    const sameTransforms =
      previous !== undefined && sameInputs(previous.transforms, levelTransforms)
    const sameTerrain = previous?.terrain === terrain
    if (sameWalls && sameAncestors && sameSupportInputs && sameTransforms && sameTerrain) continue

    const diff =
      previous && sameAncestors && (sameTerrain || (sameSupportInputs && sameTransforms))
        ? changedSupportScope(previous, supportNodesById, walls, separators, hasBasePlate, nodes)
        : null
    const dirtyScope = diff?.scope ?? null
    const wallById = new Map(walls.map((wall) => [wall.id, wall]))
    const supports = new Map<WallNode['id'], WallSlabSupport>()
    // Preserve the unfinished queue's order. Repeated edits append invalidated work,
    // rather than repeatedly restarting at wall zero during a live gesture.
    const pendingWalls = new Set(currentJob?.pendingWalls)
    for (const id of pendingWalls) if (!wallById.has(id)) pendingWalls.delete(id)
    for (const wall of walls) {
      const prevSupport =
        previous?.wallById.get(wall.id) === wall ? previous?.supports.get(wall.id) : undefined
      const canReuse =
        prevSupport &&
        (sameTerrain || !pendingDirtyWalls.has(wall.id)) &&
        dirtyScope !== null &&
        !dirtyScope.wallIds.has(wall.id) &&
        !dirtyScope.boxes.some((box) => boxesOverlap(wallBox(wall), box))
      if (canReuse) supports.set(wall.id, prevSupport)
      else pendingWalls.add(wall.id)
    }
    treatmentJobs.set(levelId, {
      state: {
        walls,
        wallById,
        separators,
        hasBasePlate,
        rooms: diff ? diff.nextRooms : null,
        proudKey,
        supportKey: '',
        ancestors,
        supportInputs,
        supportNodesById,
        supports,
        terrain,
        transforms: levelTransforms,
      },
      pendingWalls,
      proudOffsets,
    })
  }
}

function publishTreatmentLevel(levelId: string, job: TreatmentJob): void {
  const { state, proudOffsets } = job
  // Use wall order, independent of the order sliced queries completed in.
  state.supportKey = JSON.stringify(
    state.walls.map(({ id }) => {
      const support = state.supports.get(id)!
      return [id, support.elevation, support.faceDatum]
    }),
  )
  const previous = levelInputs.get(levelId)
  levelInputs.set(levelId, state)
  for (const wall of state.walls) pendingDirtyWalls.delete(wall.id)
  if (
    previous?.proudKey === state.proudKey &&
    sameTreatmentWalls(previous.walls, state.walls) &&
    previous.supportKey === state.supportKey
  )
    return
  timeSpan('wall-treatment-level', () => {
    useWallTreatmentLevelData
      .getState()
      .setLevelData(
        levelId,
        buildWallTreatmentLevelData(levelId, state.walls, proudOffsets, state.supports),
      )
  })
}

export const WallTreatmentMiterSystem = () => {
  const invalidate = useThree((state) => state.invalidate)
  useEffect(() => resetWallTreatmentLevels, [])
  useFrame(() => {
    if (advanceWallTreatmentLevels()) invalidate()
  }, -1)

  return null
}

/**
 * Registry-driven wall system bundle.
 *
 *  - **`WallSystem`** — reads `dirtyNodes`, batches by level, runs
 *    `calculateLevelMiters(levelWalls)`, rebuilds geometry via
 *    `generateExtrudedWall(node, children, miterData, slabElevation, baseElevation, baseSegments, storeyHeight)`,
 *    and cascades to adjacent walls that share a junction. This is the
 *    bulk of the wall runtime (~820 lines in viewer).
 *  - **`WallCutout`** — cutaway-mode hide/show logic based on camera
 *    direction and `frontSide` / `backSide` interior/exterior tags.
 *  - **`WallBatchSystem`** — once a level stops changing, sews its opaque
 *    walls into one mesh per material set so a floor costs a handful of
 *    draw calls instead of one per wall face run.
 *
 * Curtain walls and railings build their own mesh through the geometry
 * adapter: a glazed grid, an open guard.
 */
const wallGeometryAdapter = withRailingWalls(curtainWallGeometryAdapter)

const WallSystems = () => {
  const materialResolver = useSyncExternalStore(
    subscribeWallMaterialsResolver,
    getWallMaterialsResolver,
    getWallMaterialsResolver,
  )
  return (
    <>
      <WallTreatmentMiterSystem />
      <WallSystem geometryAdapter={wallGeometryAdapter} />
      <WallCutout materialResolver={materialResolver} />
      <WallBatchSystem />
    </>
  )
}

export default WallSystems
