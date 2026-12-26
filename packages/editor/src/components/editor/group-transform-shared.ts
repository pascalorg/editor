import {
  type AnyNode,
  type AnyNodeId,
  calculateWallMiters,
  collectParticipants,
  getWallPlanFootprint,
  isNativeWall,
  placedPoints,
  queryNodes,
  sceneRegistry,
  useScene,
  type WallNode,
} from '@pascal-app/core'
import { visitGeometry, worldBounds } from '@pascal-app/viewer'
import { Box3, Matrix4, Plane, Vector2, Vector3 } from 'three'
import { type EditorThreeContext, getEditorThreeContext } from './three-context-bridge'

// The box around a group, and the frame it is carried in. What goes with it and what moving it does
// is core's `groupPlanner`.

// Outward clearance from a bbox corner so a gizmo doesn't sit on the geometry.
export const CORNER_OFFSET = 0.3
export type Vec2 = [number, number]
export type Vec3 = [number, number, number]

const isVec3 = (v: unknown): v is Vec3 =>
  Array.isArray(v) && v.length === 3 && v.every((n) => typeof n === 'number')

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
  starts: readonly AnyNode[],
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
  for (const start of starts) {
    const node = nodes[start.id]
    const outline = isNativeWall(node) ? wallOutline(node) : []
    for (const point of outline) reach(point.x, point.y)
    const positioned = 'position' in start && isVec3(start.position)
    if (outline.length || (positioned && measureMeshes(start.id))) continue
    for (const point of placedPoints(start)) reach(point[0]!, point.at(-1)!)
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
