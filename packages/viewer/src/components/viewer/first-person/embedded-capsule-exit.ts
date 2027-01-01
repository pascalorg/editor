import * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import { findCapsuleBlocker } from './capsule-clearance'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'
import { evaluateComponentRay, isPointInsideComponent } from './closed-solid-containment'
import {
  type ClosedSolidTopology,
  getClosedSolidTopology,
  topologyCache,
} from './closed-solid-topology'
import { getTriVertexIndices } from './half-edge-table'
import { CONTAINMENT_PROBE_DIRS } from './shell-containment-ray'

interface EmbeddedExitCandidate {
  nx: number
  ny: number
  nz: number
  depth: number
}

/** Transforms a local face normal via covariant `M^{-T}` and normalizes into `out`. */
function transformLocalNormalToWorld(
  localNormal: THREE.Vector3,
  invMatrix: THREE.Matrix4,
  out: THREE.Vector3,
): boolean {
  const ie = invMatrix.elements
  out.set(
    ie[0]! * localNormal.x + ie[1]! * localNormal.y + ie[2]! * localNormal.z,
    ie[4]! * localNormal.x + ie[5]! * localNormal.y + ie[6]! * localNormal.z,
    ie[8]! * localNormal.x + ie[9]! * localNormal.y + ie[10]! * localNormal.z,
  )
  if (out.lengthSq() <= 1e-12) return false
  out.normalize()
  return true
}

/** Computes capsule-axis signed exit depth along `normal` from a plane through `triPt`. */
export function computePlaneExitDepth(
  center: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  triPt: THREE.Vector3,
  normal: THREE.Vector3,
  tmp: THREE.Vector3,
): number {
  const minSigned = tmp.subVectors(center, triPt).dot(normal) - halfLen * Math.abs(normal.y)
  return capsuleRadius - minSigned
}

/**
 * Bounded Dijkstra / best-first search resolving embedded capsule escapes across overlapping
 * solids, multi-wall junctions, and narrow gaps (`< 2 * capsuleRadius`) where greedy shortest
 * per-solid exits trap the capsule. Writes the chosen clear offset into `ws.bestClearOffset`.
 */
export function resolveOverlappingEmbeddedExit(
  position: THREE.Vector3,
  halfLen: number,
  capsuleRadius: number,
  colliderMeshes: readonly THREE.Mesh[],
  initialCandidates: ReadonlyArray<{ normal: THREE.Vector3; depth: number }>,
  initialCount: number,
  ws: CapsuleCollisionWorkspace,
  seedOrigin = false,
): number {
  const MAX_SEARCH_EXPANSIONS = 48
  const MAX_ESCAPE_DIST = 25

  const openList: Array<{ x: number; y: number; z: number; dist: number }> = []
  const visited: Array<{ x: number; y: number; z: number }> = [
    { x: position.x, y: position.y, z: position.z },
  ]
  if (seedOrigin) {
    openList.push({ x: position.x, y: position.y, z: position.z, dist: 0 })
  }

  const pushState = (tx: number, ty: number, tz: number) => {
    if (!Number.isFinite(tx) || !Number.isFinite(ty) || !Number.isFinite(tz)) return
    const dist = Math.hypot(tx - position.x, ty - position.y, tz - position.z)
    if (dist <= 1e-4 || dist > MAX_ESCAPE_DIST) return
    for (let i = 0; i < visited.length; i += 1) {
      const v = visited[i]!
      const dx = tx - v.x
      const dy = ty - v.y
      const dz = tz - v.z
      if (dx * dx + dy * dy + dz * dz < 1e-6) return
    }
    visited.push({ x: tx, y: ty, z: tz })
    openList.push({ x: tx, y: ty, z: tz, dist })
  }

  for (let i = 0; i < initialCount; i += 1) {
    const c = initialCandidates[i]!
    pushState(
      position.x + c.normal.x * c.depth,
      position.y + c.normal.y * c.depth,
      position.z + c.normal.z * c.depth,
    )
  }

  // Seed simultaneous 2-plane separation targets so floor + wall/gap or acute wedges resolve in 1 step.
  const pairLimit = Math.min(initialCount, 8)
  for (let i = 0; i < pairLimit; i += 1) {
    const ci = initialCandidates[i]!
    for (let j = i + 1; j < pairLimit; j += 1) {
      const cj = initialCandidates[j]!
      const dot = ci.normal.dot(cj.normal)
      if (Math.abs(dot) >= 1 - 1e-6) continue
      const denom = 1 - dot * dot
      const a = (ci.depth - dot * cj.depth) / denom
      const b = (cj.depth - dot * ci.depth) / denom
      if (a > 0 && b > 0) {
        pushState(
          position.x + ci.normal.x * a + cj.normal.x * b,
          position.y + ci.normal.y * a + cj.normal.y * b,
          position.z + ci.normal.z * a + cj.normal.z * b,
        )
      }
    }
  }

  // Seed with full 6-ray + closest-boundary exits for every closed solid containing `position`.
  const localInv = new THREE.Matrix4()
  const sampleVec = new THREE.Vector3()
  const triPtVec = new THREE.Vector3()
  const rayOriginLocal = new THREE.Vector3()
  const worldExitPt = new THREE.Vector3()
  const worldOutNormal = new THREE.Vector3()
  const localExits: EmbeddedExitCandidate[] = []

  for (let m = 0; m < colliderMeshes.length; m += 1) {
    const mesh = colliderMeshes[m]!
    if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) {
      continue
    }
    const bvh = mesh.geometry.boundsTree as MeshBVH
    const det = mesh.matrixWorld.determinant()
    if (Math.abs(det) < 1e-12) continue
    localInv.copy(mesh.matrixWorld).invert()
    if (mesh.geometry.boundingBox) {
      ws.probeLocalSeg.start
        .set(position.x, position.y - halfLen, position.z)
        .applyMatrix4(localInv)
      ws.probeLocalSeg.end.set(position.x, position.y + halfLen, position.z).applyMatrix4(localInv)
      ws.meshLocalBbox
        .makeEmpty()
        .expandByPoint(ws.probeLocalSeg.start)
        .expandByPoint(ws.probeLocalSeg.end)
      if (!mesh.geometry.boundingBox.intersectsBox(ws.meshLocalBbox)) continue
    }
    const topo = topologyCache.get(bvh) ?? getClosedSolidTopology(mesh.geometry, bvh, ws)
    if (topo.componentCount === 0) continue

    for (let compId = 1; compId <= topo.componentCount; compId += 1) {
      let containingSample = false
      for (let s = 0; s < 3; s += 1) {
        const sy = s === 0 ? position.y : s === 1 ? position.y + halfLen : position.y - halfLen
        sampleVec.set(position.x, sy, position.z)
        if (isPointInsideComponent(bvh, topo, compId, sampleVec, localInv, ws)) {
          containingSample = true
          break
        }
      }
      if (!containingSample) continue
      localExits.length = 0
      recordClosedComponentExits(
        bvh,
        topo,
        compId,
        sampleVec,
        mesh.matrixWorld,
        det,
        localInv,
        ws,
        (triPt, norm) => {
          const d = computePlaneExitDepth(position, halfLen, capsuleRadius, triPt, norm, ws.tempVec)
          if (d > 1e-4 && Number.isFinite(d)) {
            localExits.push({ nx: norm.x, ny: norm.y, nz: norm.z, depth: d })
          }
        },
      )
      for (let ei = 0; ei < localExits.length; ei += 1) {
        const ex = localExits[ei]!
        pushState(
          position.x + ex.nx * ex.depth,
          position.y + ex.ny * ex.depth,
          position.z + ex.nz * ex.depth,
        )
      }
    }
  }

  let bestClearDist = Number.POSITIVE_INFINITY
  let bestClearDirY = Number.NEGATIVE_INFINITY
  let expansions = 0

  while (openList.length > 0) {
    let bestIdx = 0
    for (let i = 1; i < openList.length; i += 1) {
      if (openList[i]!.dist < openList[bestIdx]!.dist) {
        bestIdx = i
      }
    }
    const cur = openList[bestIdx]!
    const last = openList.pop()!
    if (bestIdx < openList.length) openList[bestIdx] = last

    if (cur.dist > bestClearDist + 1e-5) break

    ws.candPos.set(cur.x, cur.y, cur.z)
    const blocker = findCapsuleBlocker(colliderMeshes, ws.candPos, halfLen, capsuleRadius, ws)
    if (!blocker) {
      if (cur.dist <= 1e-4) continue
      const ox = cur.x - position.x
      const oy = cur.y - position.y
      const oz = cur.z - position.z
      const dirY = oy / cur.dist
      if (
        cur.dist < bestClearDist - 1e-5 ||
        (Math.abs(cur.dist - bestClearDist) <= 1e-5 && dirY > bestClearDirY + 1e-5)
      ) {
        bestClearDist = cur.dist
        bestClearDirY = dirY
        ws.bestClearOffset.set(ox, oy, oz)
      }
      continue
    }

    if (expansions >= MAX_SEARCH_EXPANSIONS) continue
    expansions += 1

    if (blocker.kind === 'embedded') {
      const det = blocker.mesh.matrixWorld.determinant()
      if (Math.abs(det) < 1e-12) continue
      localInv.copy(blocker.mesh.matrixWorld).invert()
      sampleVec.set(blocker.sampleX, blocker.sampleY, blocker.sampleZ)
      localExits.length = 0
      recordClosedComponentExits(
        blocker.boundsTree,
        blocker.topology,
        blocker.compId,
        sampleVec,
        blocker.mesh.matrixWorld,
        det,
        localInv,
        ws,
        (triPt, norm) => {
          const d = computePlaneExitDepth(
            ws.candPos,
            halfLen,
            capsuleRadius,
            triPt,
            norm,
            ws.tempVec,
          )
          if (d > 1e-4 && Number.isFinite(d)) {
            localExits.push({ nx: norm.x, ny: norm.y, nz: norm.z, depth: d })
          }
        },
      )
      for (let ei = 0; ei < localExits.length; ei += 1) {
        const ex = localExits[ei]!
        pushState(cur.x + ex.nx * ex.depth, cur.y + ex.ny * ex.depth, cur.z + ex.nz * ex.depth)
      }
      continue
    }

    // `blocker.kind === 'shallow'`: push back off the shallow surface AND jump past the blocker.
    pushState(
      cur.x + blocker.pushNx * blocker.pushDepth,
      cur.y + blocker.pushNy * blocker.pushDepth,
      cur.z + blocker.pushNz * blocker.pushDepth,
    )

    const dirX = -blocker.pushNx
    const dirY = -blocker.pushNy
    const dirZ = -blocker.pushNz
    let pushedJump = false
    if (blocker.compId > 0) {
      const det = blocker.mesh.matrixWorld.determinant()
      if (Math.abs(det) >= 1e-12) {
        localInv.copy(blocker.mesh.matrixWorld).invert()
        triPtVec.set(
          blocker.triPtX + dirX * 1e-4,
          blocker.triPtY + dirY * 1e-4,
          blocker.triPtZ + dirZ * 1e-4,
        )
        rayOriginLocal.copy(triPtVec).applyMatrix4(localInv)
        const res = evaluateComponentRay(
          blocker.boundsTree,
          blocker.topology,
          blocker.compId,
          rayOriginLocal,
          [dirX, dirY, dirZ],
          localInv,
          ws,
        )
        const exitHit = res.outerExitHit
        if (
          exitHit?.face &&
          transformLocalNormalToWorld(exitHit.face.normal, localInv, worldOutNormal)
        ) {
          worldExitPt.copy(exitHit.point).applyMatrix4(blocker.mesh.matrixWorld)
          const dMin =
            ws.tempVec.subVectors(ws.candPos, worldExitPt).dot(worldOutNormal) -
            halfLen * Math.abs(worldOutNormal.y)
          const denom = dirX * worldOutNormal.x + dirY * worldOutNormal.y + dirZ * worldOutNormal.z
          if (denom > 1e-3) {
            const step = (capsuleRadius - dMin) / denom
            if (step > 1e-4 && step < 20) {
              pushState(cur.x + dirX * step, cur.y + dirY * step, cur.z + dirZ * step)
              pushedJump = true
            }
          }
        }

        // Also explore all 6 exits of the touched solid (handles corner contacts cleanly).
        sampleVec.set(
          blocker.triPtX - blocker.faceNx * 1e-3,
          blocker.triPtY - blocker.faceNy * 1e-3,
          blocker.triPtZ - blocker.faceNz * 1e-3,
        )
        if (
          isPointInsideComponent(
            blocker.boundsTree,
            blocker.topology,
            blocker.compId,
            sampleVec,
            localInv,
            ws,
          )
        ) {
          localExits.length = 0
          recordClosedComponentExits(
            blocker.boundsTree,
            blocker.topology,
            blocker.compId,
            sampleVec,
            blocker.mesh.matrixWorld,
            det,
            localInv,
            ws,
            (triPt, norm) => {
              const d = computePlaneExitDepth(
                ws.candPos,
                halfLen,
                capsuleRadius,
                triPt,
                norm,
                ws.tempVec,
              )
              if (d > 1e-4 && Number.isFinite(d)) {
                localExits.push({ nx: norm.x, ny: norm.y, nz: norm.z, depth: d })
              }
            },
          )
          for (let ei = 0; ei < localExits.length; ei += 1) {
            const ex = localExits[ei]!
            pushState(cur.x + ex.nx * ex.depth, cur.y + ex.ny * ex.depth, cur.z + ex.nz * ex.depth)
            pushedJump = true
          }
        }
      }
    }
    if (!pushedJump) {
      const jump = capsuleRadius + (capsuleRadius - blocker.pushDepth) + 1e-3
      pushState(cur.x + dirX * jump, cur.y + dirY * jump, cur.z + dirZ * jump)
      if (blocker.pushDepth >= capsuleRadius - 1e-5) {
        pushState(
          cur.x - blocker.faceNx * capsuleRadius,
          cur.y - blocker.faceNy * capsuleRadius,
          cur.z - blocker.faceNz * capsuleRadius,
        )
      }
    }
  }

  return Number.isFinite(bestClearDist) && bestClearDist > 1e-4 ? bestClearDist : 0
}

export function recordClosedComponentExits(
  boundsTree: MeshBVH,
  topology: ClosedSolidTopology,
  compId: number,
  position: THREE.Vector3,
  originMatrix: THREE.Matrix4,
  originDet: number,
  invMatrix: THREE.Matrix4,
  ws: CapsuleCollisionWorkspace,
  recordEmbedded: (triPt: THREE.Vector3, normal: THREE.Vector3) => void,
): void {
  ws.localPoint.copy(position).applyMatrix4(invMatrix)

  for (let dirIdx = 0; dirIdx < CONTAINMENT_PROBE_DIRS.length; dirIdx += 1) {
    const res = evaluateComponentRay(
      boundsTree,
      topology,
      compId,
      ws.localPoint,
      CONTAINMENT_PROBE_DIRS[dirIdx]!,
      invMatrix,
      ws,
    )
    const exitHit = res.outerExitHit
    if (!exitHit?.face) continue
    const worldOutNormal = ws.deepExitNormals[0]!
    if (transformLocalNormalToWorld(exitHit.face.normal, invMatrix, worldOutNormal)) {
      ws.deepExitPoints[0]!.copy(exitHit.point).applyMatrix4(originMatrix)
      recordEmbedded(ws.deepExitPoints[0]!, worldOutNormal)
    }
  }

  // Exact closest boundary point on ∂compId guarantees shortest outward separation
  // on arbitrarily rotated or non-axis-aligned closed solids.
  const tris = topology.componentTris[compId - 1]
  if (!tris) return
  const geometry = boundsTree.geometry
  const pos = geometry.getAttribute('position')
  const idx = geometry.index
  if (!pos) return

  let bestDistSq = Number.POSITIVE_INFINITY
  let foundClosest = false
  for (let i = 0; i < tris.length; i += 1) {
    const [ia, ib, ic] = getTriVertexIndices(idx, tris[i]!)
    ws.worldTri.a.fromBufferAttribute(pos, ia).applyMatrix4(originMatrix)
    ws.worldTri.b.fromBufferAttribute(pos, ib).applyMatrix4(originMatrix)
    ws.worldTri.c.fromBufferAttribute(pos, ic).applyMatrix4(originMatrix)
    ws.worldTri.needsUpdate = true
    ws.worldTri.closestPointToPoint(position, ws.closestTestPt)
    const distSq = position.distanceToSquared(ws.closestTestPt)
    if (distSq < bestDistSq) {
      ws.worldTri.getNormal(ws.closestFaceNormal)
      if (originDet < 0) ws.closestFaceNormal.negate()
      if (ws.closestFaceNormal.lengthSq() > 0.5) {
        bestDistSq = distSq
        ws.closestTriPt.copy(ws.closestTestPt)
        ws.closestTriNormal.copy(ws.closestFaceNormal)
        foundClosest = true
      }
    }
  }
  if (foundClosest) {
    recordEmbedded(ws.closestTriPt, ws.closestTriNormal)
  }
}
