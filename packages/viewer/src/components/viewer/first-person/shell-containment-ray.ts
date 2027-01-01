import * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'

const CONTAINMENT_CLUSTER_EPS = 2e-5

function normalizeTuple(x: number, y: number, z: number): [number, number, number] {
  const len = Math.hypot(x, y, z)
  return [x / len, y / len, z / len]
}

// Ordered with +Y first and orthogonal off-axis directions to avoid diagonal seam hits.
export const CONTAINMENT_PROBE_DIRS: ReadonlyArray<[number, number, number]> = [
  normalizeTuple(0.0013, 1, 0.0017),
  normalizeTuple(1, 0.0013, 0.0017),
  normalizeTuple(-1, 0.0017, -0.0013),
  normalizeTuple(0.0017, -0.0013, 1),
  normalizeTuple(-0.0013, 0.0017, -1),
  normalizeTuple(-0.0017, -1, 0.0013),
]

export function evaluateFilteredRay(
  boundsTree: MeshBVH,
  triIds: Int32Array,
  targetId: number,
  localOrigin: THREE.Vector3,
  localDir: THREE.Vector3,
  shellSign: 1 | -1,
  ws: CapsuleCollisionWorkspace,
): { inside: boolean; outerExitHit: THREE.Intersection | null } {
  ws.localRay.origin.copy(localOrigin)
  ws.localRay.direction.copy(localDir)

  const rawHits = boundsTree.raycast(ws.localRay, THREE.DoubleSide, 1e-7)
  if (rawHits.length === 0) {
    return { inside: false, outerExitHit: null }
  }

  const hits: THREE.Intersection[] = []
  for (let i = 0; i < rawHits.length; i += 1) {
    const hit = rawHits[i]!
    if (hit.faceIndex != null && triIds[hit.faceIndex] === targetId) {
      hits.push(hit)
    }
  }
  if (hits.length === 0) {
    return { inside: false, outerExitHit: null }
  }

  hits.sort((a, b) => a.distance - b.distance)

  let running = 0
  let outerExitHit: THREE.Intersection | null = null
  let start = 0
  while (start < hits.length) {
    const clusterDist = hits[start]!.distance
    let end = start + 1
    while (end < hits.length && hits[end]!.distance - clusterDist <= CONTAINMENT_CLUSTER_EPS) {
      end += 1
    }

    let acceptedCount = 0
    let clusterDelta = 0
    let clusterExitHit: THREE.Intersection | null = null
    let bestExitDot = 0

    for (let j = start; j < end; j += 1) {
      const hit = hits[j]!
      const localNormal = hit.face?.normal
      if (!localNormal) continue
      const dot = localNormal.dot(ws.localRay.direction)
      if (Math.abs(dot) <= 1e-4) continue
      const sign: 1 | -1 = dot > 0 ? 1 : -1

      let duplicate = false
      for (let k = 0; k < acceptedCount; k += 1) {
        const prev = ws.clusterHits[k]!
        if (prev.sign === sign && prev.normal.dot(localNormal) > 0.999) {
          duplicate = true
          break
        }
      }
      if (duplicate) continue

      let slot = ws.clusterHits[acceptedCount]
      if (!slot) {
        slot = { sign, dot, normal: new THREE.Vector3(), hit }
        ws.clusterHits.push(slot)
      } else {
        slot.sign = sign
        slot.dot = dot
        slot.hit = hit
      }
      slot.normal.copy(localNormal)
      acceptedCount += 1

      clusterDelta += sign
      if (sign > 0 && dot > bestExitDot) {
        bestExitDot = dot
        clusterExitHit = hit
      }
    }

    running += clusterDelta
    if (running >= 1 && !outerExitHit && clusterExitHit) {
      outerExitHit = clusterExitHit
    }
    start = end
  }

  return { inside: running * shellSign >= 1, outerExitHit }
}

export function isLocalPointInsideShell(
  boundsTree: MeshBVH,
  shellIdByTri: Int32Array,
  shellId: number,
  shellSign: 1 | -1,
  localPt: THREE.Vector3,
  ws: CapsuleCollisionWorkspace,
): boolean {
  if (typeof boundsTree.raycast !== 'function') return false
  const d0 = CONTAINMENT_PROBE_DIRS[0]!
  ws.worldDir.set(d0[0], d0[1], d0[2])
  const r0 = evaluateFilteredRay(
    boundsTree,
    shellIdByTri,
    shellId,
    localPt,
    ws.worldDir,
    shellSign,
    ws,
  ).inside

  const d1 = CONTAINMENT_PROBE_DIRS[1]!
  ws.worldDir.set(d1[0], d1[1], d1[2])
  const r1 = evaluateFilteredRay(
    boundsTree,
    shellIdByTri,
    shellId,
    localPt,
    ws.worldDir,
    shellSign,
    ws,
  ).inside
  if (r0 === r1) return r0

  const d3 = CONTAINMENT_PROBE_DIRS[3]!
  ws.worldDir.set(d3[0], d3[1], d3[2])
  return evaluateFilteredRay(boundsTree, shellIdByTri, shellId, localPt, ws.worldDir, shellSign, ws)
    .inside
}
