import {
  type AnyNode,
  type AnyNodeId,
  calculateWallMiters,
  editRecord,
  getWallPlanFootprint,
  isDerivedNode,
  isMoveLocked,
  isNativeWall,
  nodeRegistry,
  placementSurface,
  queryNodes,
  relativeSurfaceFrame,
  resolveBuildingForLevel,
  resolveNodeSurfacePose,
  resolveSupportSlabPatch,
  sceneRegistry,
  surfaceCoordinates,
  surfacePlanContains,
  useScene,
  type WallNode,
  worldPoses,
} from '@pascal-app/core'
import { frame, transformPoint } from '@pascal-app/core/procedural-items'
import { visitGeometry, worldBounds } from '@pascal-app/viewer'
import { Box3, Matrix4, Plane, Vector2, Vector3 } from 'three'
import { nodeWith } from '../../lib/node-with'
import { type EditorThreeContext, getEditorThreeContext } from './three-context-bridge'

// What a group is made of: which of the selected nodes go with it and how each one's placement
// is stored, and the box around them. What moving it does is `group-edit.ts`.

// Outward clearance from a bbox corner so a gizmo doesn't sit on the geometry.
export const CORNER_OFFSET = 0.3
export type Vec2 = [number, number]
export type Vec3 = [number, number, number]

const isVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number')
const isVec2 = (v: unknown): v is Vec2 =>
  Array.isArray(v) && v.length === 2 && v.every((n) => typeof n === 'number')
const isVec2Array = (v: unknown): v is Vec2[] => Array.isArray(v) && v.length > 0 && v.every(isVec2)

// How a participant's placement transforms rigidly around / with the group:
//   - 'vec3'     position + [x,y,z] rotation (items, …)
//   - 'scalar'   position + numeric rotation (columns)
//   - 'endpoint' start/end tuples (walls, fences)
//   - 'polygon'  [x,z] vertex arrays (slabs, ceilings, zones) — the placement
//                lives in the vertices themselves (plus optional hole rings)
export type ParticipantKind = 'vec3' | 'scalar' | 'endpoint' | 'polygon'

// A selected node qualifies when it belongs to the active level's horizontal
// frame: either parented to that level, or declared building-scoped and parented
// to the active level's building. Doors/windows parent to their wall, so they're
// excluded here and ride their wall.
function isInGroupTransformScope(
  node: AnyNode | undefined,
  levelId: string | null,
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
): boolean {
  if (!node || !levelId) return false
  if (node.parentId === levelId) return true

  if (nodeRegistry.forNode(node)?.floorplanScope !== 'building') {
    return false
  }

  const buildingId = resolveBuildingForLevel(
    levelId as AnyNodeId,
    sceneNodes as Record<AnyNodeId, AnyNode>,
  )
  return Boolean(buildingId && node.parentId === buildingId)
}

function getLegacyScenePosition(node: AnyNode): Vec3 | null {
  if (node.type !== 'elevator') return null
  const object = sceneRegistry.nodes.get(node.id)
  if (!object) return [0, 0, 0]
  return [object.position.x, object.position.y, object.position.z]
}

function getParticipantPosition(node: AnyNode): Vec3 | null {
  const p = (node as { position?: unknown }).position
  if (isVec3(p)) return p
  return getLegacyScenePosition(node)
}

function getParticipantScalarRotation(node: AnyNode): number | null {
  const r = (node as { rotation?: unknown }).rotation
  if (typeof r === 'number' && Number.isFinite(r)) return r
  if (node.type !== 'elevator') return null
  return sceneRegistry.nodes.get(node.id)?.rotation.y ?? 0
}

// Shape-only classification of a positioned placement (no level-scope check).
// Used for polygon hosts' attached children, whose parent is the host rather
// than the level.
function classifyPlacementShape(node: AnyNode): 'vec3' | 'scalar' | null {
  const p = getParticipantPosition(node)
  const r = (node as { rotation?: unknown }).rotation
  if (isVec3(p) && isVec3(r)) return 'vec3'
  if (isVec3(p) && getParticipantScalarRotation(node) !== null) return 'scalar'
  return null
}

export function classifyParticipant(
  node: AnyNode | undefined,
  levelId: string | null,
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
): ParticipantKind | null {
  if (!node || !isInGroupTransformScope(node, levelId, sceneNodes) || isMoveLocked(node))
    return null
  // The floor and the ceiling of a room are where its walls put them.
  if (isDerivedNode(node)) return null
  const shape = classifyPlacementShape(node)
  if (shape) return shape
  const start = (node as { start?: unknown }).start
  const end = (node as { end?: unknown }).end
  if (isVec2(start) && isVec2(end)) return 'endpoint'
  if (isVec2Array((node as { polygon?: unknown }).polygon)) return 'polygon'
  return null
}

/** The selected nodes a group carries: doors and windows ride their wall. */
export const groupParticipants = (
  ids: readonly string[],
  levelId: string | null,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): string[] => ids.filter((id) => classifyParticipant(nodes[id], levelId, nodes) !== null)

// Pre-drag placement snapshot + how to transform it. `holes` is null when the
// kind carries no holes field (zone), so patches never write one onto it.
export type ParticipantStart =
  | { id: AnyNodeId; kind: 'vec3'; position: Vec3; rotation: Vec3 }
  | { id: AnyNodeId; kind: 'scalar'; position: Vec3; rotation: number }
  | { id: AnyNodeId; kind: 'endpoint'; start: Vec2; end: Vec2 }
  | { id: AnyNodeId; kind: 'polygon'; polygon: Vec2[]; holes: Vec2[][] | null }

// The selected participants as they stand, with what rides them in the same frame.
export function collectParticipants(
  ids: readonly string[],
  sceneNodes: Readonly<Record<string, AnyNode | undefined>>,
  levelId: string | null,
): ParticipantStart[] {
  const starts: ParticipantStart[] = []
  for (const id of ids) {
    const node = sceneNodes[id]
    const kind = classifyParticipant(node, levelId, sceneNodes)
    if (!node || !kind) continue
    if (kind === 'vec3') {
      const n = node as AnyNode & { position: Vec3; rotation: Vec3 }
      const position = getParticipantPosition(node)
      if (!position) continue
      starts.push({
        id: id as AnyNodeId,
        kind,
        position: [position[0], position[1], position[2]],
        rotation: [n.rotation[0], n.rotation[1], n.rotation[2]],
      })
    } else if (kind === 'scalar') {
      const position = getParticipantPosition(node)
      const rotation = getParticipantScalarRotation(node)
      if (!(position && rotation !== null)) continue
      starts.push({
        id: id as AnyNodeId,
        kind,
        position: [position[0], position[1], position[2]],
        rotation,
      })
    } else if (kind === 'endpoint') {
      const n = node as AnyNode & { start: Vec2; end: Vec2 }
      starts.push({
        id: id as AnyNodeId,
        kind,
        start: [n.start[0], n.start[1]],
        end: [n.end[0], n.end[1]],
      })
    } else {
      const n = node as AnyNode & { polygon: Vec2[]; holes?: Vec2[][] }
      starts.push({
        id: id as AnyNodeId,
        kind,
        polygon: n.polygon.map(([x, z]) => [x, z] as Vec2),
        holes: Array.isArray(n.holes)
          ? n.holes.map((hole) => hole.map(([x, z]) => [x, z] as Vec2))
          : null,
      })
    }
  }

  // Polygon hosts (slab/ceiling) rebuild their geometry from vertices rather
  // than transforming a group, so — unlike wall children, which ride the wall
  // mesh — their attached children (ceiling-mounted items) must transform
  // explicitly. Their positions are stored in the level frame (the host group
  // sits at the origin), so the same rigid patches apply.
  const includedIds = new Set<string>(starts.map((s) => s.id))
  for (const s of [...starts]) {
    if (s.kind !== 'polygon') continue
    const host = sceneNodes[s.id]
    const childIds = (host as { children?: string[] } | undefined)?.children
    if (!Array.isArray(childIds)) continue
    for (const childId of childIds) {
      if (includedIds.has(childId)) continue
      const child = sceneNodes[childId]
      if (!child) continue
      const shape = classifyPlacementShape(child)
      const position = child ? getParticipantPosition(child) : null
      if (!(shape && position)) continue
      if (shape === 'vec3') {
        const c = child as AnyNode & { rotation: Vec3 }
        starts.push({
          id: childId as AnyNodeId,
          kind: 'vec3',
          position: [position[0], position[1], position[2]],
          rotation: [c.rotation[0], c.rotation[1], c.rotation[2]],
        })
      } else {
        const rotation = getParticipantScalarRotation(child)
        if (rotation === null) continue
        starts.push({
          id: childId as AnyNodeId,
          kind: 'scalar',
          position: [position[0], position[1], position[2]],
          rotation,
        })
      }
      includedIds.add(childId)
    }
  }

  return starts
}

// Per-node field patch: where the group takes one node.
export type GroupPatch = readonly [AnyNodeId, Record<string, unknown>]

export type GroupPlanBounds = { minX: number; minZ: number; maxX: number; maxZ: number }

const planCorner = new Vector3()
const planMatrix = new Matrix4()

/**
 * The selection's footprint in the level frame — the plan's own coordinates,
 * measured from node data wherever the plan draws from data: walls by their
 * mitered outline, polygon hosts (slab, ceiling, zone) by their polygon, fences
 * by their run. Only placed objects (items, columns, stairs…) measure their
 * meshes: bounds go through `frameInv × matrixWorld` (a world box can't be
 * carried into a rotated building's frame), placeholders — unbuilt while the
 * 3D scene is paused in 2D-only view — are skipped, and a node with no built
 * mesh falls back to its anchor.
 */
export function groupPlanBounds(
  starts: ParticipantStart[],
  frameInv: Matrix4,
): GroupPlanBounds | null {
  const nodes = useScene.document.retainedView().nodes
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  const reach = (x: number, z: number) => {
    minX = Math.min(minX, x)
    minZ = Math.min(minZ, z)
    maxX = Math.max(maxX, x)
    maxZ = Math.max(maxZ, z)
  }
  const miters = new Map<string | null, ReturnType<typeof calculateWallMiters>>()
  const wallOutline = (wall: WallNode) => {
    const levelId = wall.parentId ?? null
    let levelMiters = miters.get(levelId)
    if (!levelMiters) {
      levelMiters = calculateWallMiters(
        queryNodes(nodes, { parentId: levelId }).filter((node): node is WallNode =>
          isNativeWall(node),
        ),
      )
      miters.set(levelId, levelMiters)
    }
    return getWallPlanFootprint(wall, levelMiters)
  }
  const measureMeshes = (id: string) => {
    const obj = sceneRegistry.nodes.get(id as AnyNodeId)
    if (!obj) return false
    obj.updateWorldMatrix(true, true)
    let found = false
    visitGeometry(obj, (geometry, world, visible) => {
      if (!visible || geometry.userData.placeholder) return
      // Always fresh: geometries rebuilt in place keep a stale cached box.
      geometry.computeBoundingBox()
      const bounds = geometry.boundingBox
      if (!bounds || bounds.isEmpty()) return
      planMatrix.multiplyMatrices(frameInv, world)
      for (let corner = 0; corner < 8; corner++) {
        planCorner
          .set(
            corner & 1 ? bounds.max.x : bounds.min.x,
            corner & 2 ? bounds.max.y : bounds.min.y,
            corner & 4 ? bounds.max.z : bounds.min.z,
          )
          .applyMatrix4(planMatrix)
        reach(planCorner.x, planCorner.z)
      }
      found = true
    })
    return found
  }
  for (const s of starts) {
    const node = nodes[s.id]
    if (s.kind === 'endpoint') {
      const outline = isNativeWall(node) ? wallOutline(node) : []
      if (outline.length > 0) {
        for (const point of outline) reach(point.x, point.y)
        continue
      }
      reach(s.start[0], s.start[1])
      reach(s.end[0], s.end[1])
      const path = (node as { path?: unknown } | undefined)?.path
      if (isVec2Array(path)) for (const [x, z] of path) reach(x, z)
    } else if (s.kind === 'polygon') {
      for (const [x, z] of s.polygon) reach(x, z)
    } else if (!measureMeshes(s.id)) {
      reach(s.position[0], s.position[2])
    }
  }
  return Number.isFinite(minX) ? { minX, minZ, maxX, maxZ } : null
}

/** `groupPlanBounds` for a selection: the dashed boxes and gizmos measure this. */
export function computeGroupPlanBox(ids: string[], levelId: string | null): GroupPlanBounds | null {
  const starts = collectParticipants(ids, useScene.document.retainedView().nodes, levelId)
  return groupPlanBounds(starts, levelFrame(levelId).inverse)
}

export const planBoundsCenter = (b: GroupPlanBounds): Vec2 => [
  (b.minX + b.maxX) / 2,
  (b.minZ + b.maxZ) / 2,
]

// Re-seed the footprint after a mid-gesture rotation by orbiting the box
// corners and re-fitting an axis-aligned box. Re-measuring the rotated DATA
// extents instead would slide the centre off the pivot the snapshots turned
// around, dragging the alignment anchors away from the group under the cursor.
export function rotatePlanBounds(
  b: GroupPlanBounds,
  center: { x: number; z: number },
  delta: number,
): GroupPlanBounds {
  const cos = Math.cos(delta)
  const sin = Math.sin(delta)
  let minX = Number.POSITIVE_INFINITY
  let minZ = Number.POSITIVE_INFINITY
  let maxX = Number.NEGATIVE_INFINITY
  let maxZ = Number.NEGATIVE_INFINITY
  const corners: Vec2[] = [
    [b.minX, b.minZ],
    [b.maxX, b.minZ],
    [b.maxX, b.maxZ],
    [b.minX, b.maxZ],
  ]
  for (const [x, z] of corners) {
    const dx = x - center.x
    const dz = z - center.z
    const rx = center.x + dx * cos - dz * sin
    const rz = center.z + dx * sin + dz * cos
    minX = Math.min(minX, rx)
    minZ = Math.min(minZ, rz)
    maxX = Math.max(maxX, rx)
    maxZ = Math.max(maxZ, rz)
  }
  return { minX, minZ, maxX, maxZ }
}

// Frozen world matrix of the level group + its inverse. A node's placement
// (`position` / `start` / `end`) is stored in its parent level's frame, but the
// gizmos raycast the ground plane in WORLD space. When the building is rotated
// those frames diverge, so a world-space drag delta / rotation pivot must be
// converted into the level frame before it's written back to placements —
// otherwise the move drifts off-axis from the cursor and the rotation orbits a
// displaced centre. Returns identity matrices when the level isn't mounted, which
// collapses to the old behaviour (world == local) for an unrotated building.
export function levelFrame(levelId: string | null): { matrix: Matrix4; inverse: Matrix4 } {
  const obj = levelId ? sceneRegistry.nodes.get(levelId as AnyNodeId) : null
  if (!obj) return { matrix: new Matrix4(), inverse: new Matrix4() }
  obj.updateWorldMatrix(true, false)
  const matrix = obj.matrixWorld.clone()
  return { matrix, inverse: matrix.clone().invert() }
}

// World-space union bounding box of the selected meshes, or null if none are
// mounted yet. Used to place the gizmos (which are portalled to the scene root,
// so they live in world space); placement writes convert back to the level frame
// via `levelFrame`.
export function computeGroupBox(ids: string[]): Box3 | null {
  const box = new Box3()
  const tmp = new Box3()
  let found = false
  for (const id of ids) {
    const obj = sceneRegistry.nodes.get(id)
    if (!obj) continue
    obj.updateWorldMatrix(true, true)
    worldBounds(obj, tmp)
    if (tmp.isEmpty()) continue
    box.union(tmp)
    found = true
  }
  return found ? box : null
}

/**
 * What carries nodes over the 3D view: the pointer read half way up them, where they are taken
 * hold of. On the floor it would be read far behind them, and they would jump there first.
 */
export function carryPlane(
  ids: string[],
  view: () => EditorThreeContext | null = getEditorThreeContext,
): (clientX: number, clientY: number) => Vector3 | null {
  const box = computeGroupBox(ids)
  const plane = new Plane(new Vector3(0, 1, 0), box ? -(box.min.y + box.max.y) / 2 : 0)
  return (clientX, clientY) => {
    const three = view()
    if (!three) return null
    const rect = three.domElement.getBoundingClientRect()
    const pointer = new Vector2(
      ((clientX - rect.left) / rect.width) * 2 - 1,
      -((clientY - rect.top) / rect.height) * 2 + 1,
    )
    three.raycaster.setFromCamera(pointer, three.camera)
    return three.raycaster.ray.intersectPlane(plane, new Vector3())
  }
}

const yawOf = (rotation: unknown): number | null =>
  typeof rotation === 'number' ? rotation : isVec3(rotation) ? rotation[1] : null

/**
 * The stored edits for a carried group. A member resting on a surface or a grid line takes its
 * position from that link, so the link moves with it: its place on the surface is rewritten, or
 * the link is dropped once the group has carried it off.
 */
export function groupUpdates(
  patches: readonly GroupPatch[],
  nodes: Readonly<Record<string, AnyNode>> = useScene.getState().nodes,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const moved = new Set<string>(patches.map(([id]) => id))
  const after = editRecord(nodes as Record<string, AnyNode>)
  for (const [id, patch] of patches) if (nodes[id]) after[id] = nodeWith(nodes[id], patch)
  const poses = worldPoses(after, { explicitParents: true })
  const updates: { id: AnyNodeId; data: Partial<AnyNode> }[] = []
  for (const [id, patch] of patches) {
    const node = after[id]
    if (!node) continue
    const data: Record<string, unknown> = { ...patch }
    updates.push({ id, data: data as Partial<AnyNode> })
    const position = patch.position as Vec3 | undefined
    if (!position) continue

    const plan = 'planBinding' in node ? node.planBinding : undefined
    if (plan && ![plan.primary, plan.secondary].every((axis) => !axis || moved.has(axis.target)))
      data.planBinding = undefined

    const binding = 'surfaceBinding' in node ? node.surfaceBinding : undefined
    const host = binding ? after[binding.target] : undefined
    if (!(binding && host)) continue
    const get = (key: string) => after[key]
    const parent = node.parentId ? poses.pose(node.parentId) : null
    const local = relativeSurfaceFrame(
      frame(parent ? transformPoint(parent, position) : position),
      poses.pose(host.id) ?? frame([0, 0, 0]),
    ).position
    const at = surfaceCoordinates(host, binding.feature, local, get)
    const surfaceBinding = { ...binding, u: at.u, v: at.v }
    const pose = (turn: number) =>
      resolveNodeSurfacePose(node, surfaceBinding, node.parentId, after, turn)
    const turn = ('surfaceRotation' in node ? node.surfaceRotation : 0) ?? 0
    const rested = pose(turn)
    const stays =
      Math.hypot(rested.position[0] - position[0], rested.position[2] - position[2]) < 1e-3 &&
      (moved.has(host.id) || surfacePlanContains(host, local, get))
    if (!stays) {
      Object.assign(data, { surfaceBinding: undefined, surfaceRotation: undefined })
      if (placementSurface(host) === 'floor')
        data.position = [position[0], binding.offset, position[2]]
      Object.assign(
        data,
        resolveSupportSlabPatch(nodeWith(node, data), after as Record<string, AnyNode>),
      )
      continue
    }
    data.surfaceBinding = surfaceBinding
    const wanted = yawOf(patch.rotation)
    const shown = yawOf(rested.rotation)
    if (binding.pose === 'normal' && wanted !== null && shown !== null) {
      const surfaceRotation = turn + wanted - shown
      if (Math.abs(wanted - shown) > 1e-9) data.surfaceRotation = surfaceRotation
      Object.assign(data, pose(surfaceRotation))
    } else Object.assign(data, rested)
  }
  return updates
}
