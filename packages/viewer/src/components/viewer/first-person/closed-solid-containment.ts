import type * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'
import {
  type ClosedSolidTopology,
  getClosedSolidTopology,
  topologyCache,
} from './closed-solid-topology'
import { CONTAINMENT_PROBE_DIRS, evaluateFilteredRay } from './shell-containment-ray'

function pointInsideLocalBounds(
  bounds: Float64Array,
  compId: number,
  point: THREE.Vector3,
): boolean {
  const b = (compId - 1) * 6
  return (
    point.x >= bounds[b]! - 1e-5 &&
    point.x <= bounds[b + 3]! + 1e-5 &&
    point.y >= bounds[b + 1]! - 1e-5 &&
    point.y <= bounds[b + 4]! + 1e-5 &&
    point.z >= bounds[b + 2]! - 1e-5 &&
    point.z <= bounds[b + 5]! + 1e-5
  )
}

export function evaluateComponentRay(
  boundsTree: MeshBVH,
  topology: ClosedSolidTopology,
  compId: number,
  localOrigin: THREE.Vector3,
  worldDir: readonly [number, number, number],
  invMatrix: THREE.Matrix4,
  ws: CapsuleCollisionWorkspace,
): { inside: boolean; outerExitHit: THREE.Intersection | null } {
  ws.worldDir.set(worldDir[0], worldDir[1], worldDir[2]).transformDirection(invMatrix)
  return evaluateFilteredRay(
    boundsTree,
    topology.triComponent,
    compId,
    localOrigin,
    ws.worldDir,
    1,
    ws,
  )
}

export function isPointInsideComponent(
  boundsTree: MeshBVH,
  topology: ClosedSolidTopology,
  compId: number,
  worldPoint: THREE.Vector3,
  invMatrix: THREE.Matrix4,
  ws: CapsuleCollisionWorkspace,
): boolean {
  if (typeof boundsTree.raycast !== 'function') return false
  ws.localPoint.copy(worldPoint).applyMatrix4(invMatrix)
  if (!pointInsideLocalBounds(topology.componentBounds, compId, ws.localPoint)) {
    return false
  }

  const r0 = evaluateComponentRay(
    boundsTree,
    topology,
    compId,
    ws.localPoint,
    CONTAINMENT_PROBE_DIRS[0]!,
    invMatrix,
    ws,
  ).inside
  const r1 = evaluateComponentRay(
    boundsTree,
    topology,
    compId,
    ws.localPoint,
    CONTAINMENT_PROBE_DIRS[1]!,
    invMatrix,
    ws,
  ).inside
  if (r0 === r1) return r0
  return evaluateComponentRay(
    boundsTree,
    topology,
    compId,
    ws.localPoint,
    CONTAINMENT_PROBE_DIRS[3]!,
    invMatrix,
    ws,
  ).inside
}

/**
 * Returns true if `worldPoint` lies inside any closed solid component across `colliderMeshes`.
 * Uses `ws.probeInvMatrix` so the outer mesh iteration's `ws.invMatrix` remains intact.
 */
export function isPointInsideAnyClosedComponent(
  colliderMeshes: readonly THREE.Mesh[],
  worldPoint: THREE.Vector3,
  ws: CapsuleCollisionWorkspace,
): boolean {
  for (let m = 0; m < colliderMeshes.length; m += 1) {
    const mesh = colliderMeshes[m]!
    if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) {
      continue
    }
    const bvh = mesh.geometry.boundsTree as MeshBVH

    const det = mesh.matrixWorld.determinant()
    if (Math.abs(det) < 1e-12) continue
    ws.probeInvMatrix.copy(mesh.matrixWorld).invert()
    ws.localPoint.copy(worldPoint).applyMatrix4(ws.probeInvMatrix)
    if (mesh.geometry.boundingBox && !mesh.geometry.boundingBox.containsPoint(ws.localPoint))
      continue
    const topo = topologyCache.get(bvh) ?? getClosedSolidTopology(mesh.geometry, bvh, ws)
    if (topo.componentCount === 0) continue

    for (let compId = 1; compId <= topo.componentCount; compId += 1) {
      if (!pointInsideLocalBounds(topo.componentBounds, compId, ws.localPoint)) continue
      if (isPointInsideComponent(bvh, topo, compId, worldPoint, ws.probeInvMatrix, ws)) {
        return true
      }
    }
  }
  return false
}

export interface ContainingClosedComponentHit {
  mesh: THREE.Mesh
  boundsTree: MeshBVH
  topology: ClosedSolidTopology
  compId: number
  sampleX: number
  sampleY: number
  sampleZ: number
}

/**
 * Returns the first closed solid component across `colliderMeshes` containing the capsule
 * center or axis endpoints (`+halfLen`/`-halfLen`), or `null` if none contain those points.
 */
export function findContainingClosedComponent(
  colliderMeshes: readonly THREE.Mesh[],
  center: THREE.Vector3,
  halfLen: number,
  ws: CapsuleCollisionWorkspace,
): ContainingClosedComponentHit | null {
  for (let s = 0; s < 3; s += 1) {
    const sy = s === 0 ? center.y : s === 1 ? center.y + halfLen : center.y - halfLen
    ws.probePoint.set(center.x, sy, center.z)
    for (let m = 0; m < colliderMeshes.length; m += 1) {
      const mesh = colliderMeshes[m]!
      if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) {
        continue
      }
      const bvh = mesh.geometry.boundsTree as MeshBVH

      const det = mesh.matrixWorld.determinant()
      if (Math.abs(det) < 1e-12) continue
      ws.probeInvMatrix.copy(mesh.matrixWorld).invert()
      if (
        mesh.geometry.boundingBox &&
        !mesh.geometry.boundingBox.containsPoint(
          ws.localPoint.copy(ws.probePoint).applyMatrix4(ws.probeInvMatrix),
        )
      )
        continue
      const topo = topologyCache.get(bvh) ?? getClosedSolidTopology(mesh.geometry, bvh, ws)
      if (topo.componentCount === 0) continue

      for (let compId = 1; compId <= topo.componentCount; compId += 1) {
        if (isPointInsideComponent(bvh, topo, compId, ws.probePoint, ws.probeInvMatrix, ws)) {
          return {
            mesh,
            boundsTree: bvh,
            topology: topo,
            compId,
            sampleX: ws.probePoint.x,
            sampleY: ws.probePoint.y,
            sampleZ: ws.probePoint.z,
          }
        }
      }
    }
  }
  return null
}
