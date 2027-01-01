import type * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'
import {
  type ContainingClosedComponentHit,
  findContainingClosedComponent,
  isPointInsideComponent,
} from './closed-solid-containment'
import {
  type ClosedSolidTopology,
  getClosedSolidTopology,
  topologyCache,
} from './closed-solid-topology'

export const SHALLOW_PINCH_OPPOSING_DOT = -0.45

interface CapsuleShallowBlocker {
  kind: 'shallow'
  mesh: THREE.Mesh
  boundsTree: MeshBVH
  topology: ClosedSolidTopology
  compId: number
  triPtX: number
  triPtY: number
  triPtZ: number
  faceNx: number
  faceNy: number
  faceNz: number
  pushNx: number
  pushNy: number
  pushNz: number
  pushDepth: number
}

type CapsuleBlocker = ({ kind: 'embedded' } & ContainingClosedComponentHit) | CapsuleShallowBlocker

/**
 * Performs full-capsule clearance validation at `center` against `colliderMeshes`: checks
 * closed-solid containment on the axis and BVH surface distance across the whole capsule
 * radius so narrow gaps (`< 2 * capsuleRadius`) and overlapping solids are never accepted.
 */
export function findCapsuleBlocker(
  colliderMeshes: readonly THREE.Mesh[],
  center: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  ws: CapsuleCollisionWorkspace,
): CapsuleBlocker | null {
  const contained = findContainingClosedComponent(colliderMeshes, center, halfLen, ws)
  if (contained) {
    return { kind: 'embedded', ...contained }
  }

  const CLEAR_PENETRATION_TOL = 5e-4
  let deepestDist = capsuleRadius - CLEAR_PENETRATION_TOL
  let deepestMeshIdx = -1
  let deepestTriIdx = -1

  ws.probeWorldSeg.start.set(center.x, center.y + halfLen, center.z)
  ws.probeWorldSeg.end.set(center.x, center.y - halfLen, center.z)

  for (let m = 0; m < colliderMeshes.length; m += 1) {
    const mesh = colliderMeshes[m]!
    if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) {
      continue
    }
    const originMatrix = mesh.matrixWorld
    const originDet = originMatrix.determinant()
    if (Math.abs(originDet) < 1e-12) continue

    ws.probeInvMatrix.copy(originMatrix).invert()
    const e = ws.probeInvMatrix.elements
    ws.probeRadiusExtent.set(
      capsuleRadius * Math.hypot(e[0]!, e[4]!, e[8]!),
      capsuleRadius * Math.hypot(e[1]!, e[5]!, e[9]!),
      capsuleRadius * Math.hypot(e[2]!, e[6]!, e[10]!),
    )

    ws.probeLocalSeg.copy(ws.probeWorldSeg).applyMatrix4(ws.probeInvMatrix)
    ws.probeLocalBbox
      .makeEmpty()
      .expandByPoint(ws.probeLocalSeg.start)
      .expandByPoint(ws.probeLocalSeg.end)
    ws.probeLocalBbox.min.sub(ws.probeRadiusExtent)
    ws.probeLocalBbox.max.add(ws.probeRadiusExtent)

    const bvh = mesh.geometry.boundsTree as MeshBVH
    bvh.shapecast({
      intersectsBounds: (box) => box.intersectsBox(ws.probeLocalBbox),
      intersectsTriangle: (tri, triangleIndex) => {
        ws.probeWorldTri.a.copy(tri.a).applyMatrix4(originMatrix)
        ws.probeWorldTri.b.copy(tri.b).applyMatrix4(originMatrix)
        ws.probeWorldTri.c.copy(tri.c).applyMatrix4(originMatrix)
        ws.probeWorldTri.needsUpdate = true

        const dist = ws.probeWorldTri.closestPointToSegment(
          ws.probeWorldSeg,
          ws.probeTriPt,
          ws.probeCapPt,
        )
        if (!Number.isFinite(dist) || dist >= deepestDist) return
        ws.probeWorldTri.getNormal(ws.probeFaceNormal)
        if (originDet < 0) ws.probeFaceNormal.negate()
        if (ws.probeFaceNormal.lengthSq() <= 0.5) return

        deepestDist = dist
        deepestMeshIdx = m
        deepestTriIdx = triangleIndex
        ws.probeDeepestTriPt.copy(ws.probeTriPt)
        ws.probeDeepestCapPt.copy(ws.probeCapPt)
        ws.probeDeepestFaceNormal.copy(ws.probeFaceNormal)
      },
    })
  }

  const deepestMesh = deepestMeshIdx >= 0 ? colliderMeshes[deepestMeshIdx] : undefined
  if (!deepestMesh || deepestTriIdx < 0) return null

  const bvh = deepestMesh.geometry.boundsTree as MeshBVH
  const topo = topologyCache.get(bvh) ?? getClosedSolidTopology(deepestMesh.geometry, bvh, ws)
  const compId = topo.triComponent[deepestTriIdx] ?? 0

  if (deepestDist <= 1e-5 && compId > 0) {
    ws.probeInvMatrix.copy(deepestMesh.matrixWorld).invert()
    for (const eps of [1e-3, 1e-4]) {
      const sx = ws.probeDeepestTriPt.x - ws.probeDeepestFaceNormal.x * eps
      const sy = ws.probeDeepestTriPt.y - ws.probeDeepestFaceNormal.y * eps
      const sz = ws.probeDeepestTriPt.z - ws.probeDeepestFaceNormal.z * eps
      ws.probePoint.set(sx, sy, sz)
      if (isPointInsideComponent(bvh, topo, compId, ws.probePoint, ws.probeInvMatrix, ws)) {
        return {
          kind: 'embedded',
          mesh: deepestMesh,
          boundsTree: bvh,
          topology: topo,
          compId,
          sampleX: sx,
          sampleY: sy,
          sampleZ: sz,
        }
      }
    }
  }

  let pushNx = ws.probeDeepestFaceNormal.x
  let pushNy = ws.probeDeepestFaceNormal.y
  let pushNz = ws.probeDeepestFaceNormal.z
  if (deepestDist > 1e-5) {
    const invDist = 1 / deepestDist
    pushNx = (ws.probeDeepestCapPt.x - ws.probeDeepestTriPt.x) * invDist
    pushNy = (ws.probeDeepestCapPt.y - ws.probeDeepestTriPt.y) * invDist
    pushNz = (ws.probeDeepestCapPt.z - ws.probeDeepestTriPt.z) * invDist
  }

  return {
    kind: 'shallow',
    mesh: deepestMesh,
    boundsTree: bvh,
    topology: topo,
    compId,
    triPtX: ws.probeDeepestTriPt.x,
    triPtY: ws.probeDeepestTriPt.y,
    triPtZ: ws.probeDeepestTriPt.z,
    faceNx: ws.probeDeepestFaceNormal.x,
    faceNy: ws.probeDeepestFaceNormal.y,
    faceNz: ws.probeDeepestFaceNormal.z,
    pushNx,
    pushNy,
    pushNz,
    pushDepth: capsuleRadius - deepestDist,
  }
}

/**
 * Returns true if placing the capsule at `center` is embedded inside a closed solid or trapped in
 * opposing/unresolvable shallow contacts within up to 3 orthogonal slide hops. Uses dedicated
 * `ws.pinchProbePos` and `ws.pinchCheckNormals` so caller scratch vectors remain intact.
 */
export function isPositionPinchedOrEmbedded(
  colliderMeshes: readonly THREE.Mesh[],
  center: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  ws: CapsuleCollisionWorkspace,
  initialNormal?: THREE.Vector3,
): boolean {
  ws.pinchProbePos.copy(center)
  let normalCount = 0
  if (initialNormal) {
    ws.pinchCheckNormals[0]!.copy(initialNormal)
    normalCount = 1
  }
  for (let hop = 0; hop <= 3; hop += 1) {
    const blocker = findCapsuleBlocker(colliderMeshes, ws.pinchProbePos, halfLen, capsuleRadius, ws)
    if (!blocker) return false
    if (blocker.kind === 'embedded') return true
    for (let h = 0; h < normalCount; h += 1) {
      const hn = ws.pinchCheckNormals[h]!
      if (
        blocker.pushNx * hn.x + blocker.pushNy * hn.y + blocker.pushNz * hn.z <
        SHALLOW_PINCH_OPPOSING_DOT
      ) {
        return true
      }
    }
    if (hop === 3) return true
    ws.pinchProbePos.x += blocker.pushNx * blocker.pushDepth
    ws.pinchProbePos.y += blocker.pushNy * blocker.pushDepth
    ws.pinchProbePos.z += blocker.pushNz * blocker.pushDepth
    if (normalCount < ws.pinchCheckNormals.length) {
      ws.pinchCheckNormals[normalCount]!.set(blocker.pushNx, blocker.pushNy, blocker.pushNz)
      normalCount += 1
    }
  }
  return false
}

/**
 * Computes the exact simultaneous 2-plane outward separation vector `alpha * nA + beta * nB`
 * for an opposing pair of corridor walls (`dot < SHALLOW_PINCH_OPPOSING_DOT`). Only accepts short
 * continuous separations (`<= capsuleRadius - 1e-3`) whose destination is neither embedded nor pinched.
 */
export function tryComputeWedgeSeparation(
  position: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  colliderMeshes: readonly THREE.Mesh[],
  nA: THREE.Vector3,
  dA: number,
  nB: THREE.Vector3,
  dB: number,
  ws: CapsuleCollisionWorkspace,
  outOffset: THREE.Vector3,
): number {
  const dot = nA.dot(nB)
  if (dot >= SHALLOW_PINCH_OPPOSING_DOT) return 0
  const denom = 1 - dot * dot
  if (denom <= 1e-10) return 0
  const alpha = (dA - dot * dB) / denom
  const beta = (dB - dot * dA) / denom
  if (!(alpha > 0 && beta > 0)) return 0

  outOffset.set(nA.x * alpha + nB.x * beta, nA.y * alpha + nB.y * beta, nA.z * alpha + nB.z * beta)
  const wLen = outOffset.length()
  if (!(wLen > 1e-9 && wLen <= capsuleRadius - 1e-3)) return 0

  ws.wedgeCandPos.copy(position).add(outOffset)
  const blocker = findCapsuleBlocker(colliderMeshes, ws.wedgeCandPos, halfLen, capsuleRadius, ws)
  if (blocker) {
    if (blocker.kind === 'embedded') return 0
    const invLen = 1 / wLen
    const bx = blocker.pushNx
    const by = blocker.pushNy
    const bz = blocker.pushNz
    if (
      bx * nA.x + by * nA.y + bz * nA.z < SHALLOW_PINCH_OPPOSING_DOT ||
      bx * nB.x + by * nB.y + bz * nB.z < SHALLOW_PINCH_OPPOSING_DOT ||
      (bx * outOffset.x + by * outOffset.y + bz * outOffset.z) * invLen < SHALLOW_PINCH_OPPOSING_DOT
    ) {
      return 0
    }
    if (isPositionPinchedOrEmbedded(colliderMeshes, ws.wedgeCandPos, halfLen, capsuleRadius, ws)) {
      return 0
    }
  }
  return wLen
}

/**
 * Binary-searches along `[prevPos, currPos]` to stop a moving capsule cleanly just before entering
 * a pinched constriction without retreating behind `prevPos` or jumping across walls.
 */
export function bisectBackToNonPinched(
  prevPos: THREE.Vector3,
  currPos: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  colliderMeshes: readonly THREE.Mesh[],
  ws: CapsuleCollisionWorkspace,
  outTarget: THREE.Vector3,
): void {
  const prevWasClear =
    findCapsuleBlocker(colliderMeshes, prevPos, halfLen, capsuleRadius, ws) === null
  let lo = 0
  let hi = 1
  for (let step = 0; step < 6; step += 1) {
    const mid = (lo + hi) * 0.5
    ws.bisectMid.copy(prevPos).lerp(currPos, mid)
    const ok = prevWasClear
      ? findCapsuleBlocker(colliderMeshes, ws.bisectMid, halfLen, capsuleRadius, ws) === null
      : !isPositionPinchedOrEmbedded(colliderMeshes, ws.bisectMid, halfLen, capsuleRadius, ws)
    if (ok) {
      lo = mid
    } else {
      hi = mid
    }
  }
  outTarget.copy(prevPos).lerp(currPos, lo)
}
