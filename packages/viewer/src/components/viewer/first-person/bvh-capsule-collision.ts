import * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import {
  bisectBackToNonPinched,
  findCapsuleBlocker,
  isPositionPinchedOrEmbedded,
  SHALLOW_PINCH_OPPOSING_DOT,
  tryComputeWedgeSeparation,
} from './capsule-clearance'
import {
  type CapsuleCollisionWorkspace,
  createCapsuleCollisionWorkspace,
} from './capsule-collision-workspace'
import { isPointInsideAnyClosedComponent, isPointInsideComponent } from './closed-solid-containment'
import { getClosedSolidTopology } from './closed-solid-topology'
import {
  computePlaneExitDepth,
  recordClosedComponentExits,
  resolveOverlappingEmbeddedExit,
} from './embedded-capsule-exit'

export interface StepCapsuleCollisionParams {
  position: THREE.Vector3
  velocity: THREE.Vector3
  colliderMeshes: THREE.Mesh[]
  capsuleRadius: number
  capsuleLength: number
  delta: number
  maxIterations?: number
  maxSubstepFraction?: number
  maxSubsteps?: number
  pushBackDamping?: number
  pushBackThreshold?: number
  workspace?: CapsuleCollisionWorkspace
}

const DEFAULT_MAX_ITERATIONS = 6
const DEFAULT_MAX_SUBSTEP_FRACTION = 0.35
const DEFAULT_MAX_SUBSTEPS = 16
const CROSS_SURFACE_TOLERANCE_SQ = 1e-4

const SHALLOW_PINCH_DEPTH_EPS = 1e-4

/**
 * Advances a vertical capsule along `velocity` over `delta` using movement sub-steps
 * and iterative positional separation against BVH collider meshes.
 *
 * Unlike raw center-minus-triangle normals, crossed thin/single-sided faces resolve
 * using the world-space triangle's plane normal when the step's center path pierces
 * the triangle, preventing tunneling through thin partition walls and window glazing
 * even under non-uniform or mirrored transforms.
 */
export function stepCapsuleWithBvhCollisions({
  position,
  velocity,
  colliderMeshes,
  capsuleRadius,
  capsuleLength,
  delta,
  maxIterations = DEFAULT_MAX_ITERATIONS,
  maxSubstepFraction = DEFAULT_MAX_SUBSTEP_FRACTION,
  maxSubsteps = DEFAULT_MAX_SUBSTEPS,
  pushBackDamping = 1,
  pushBackThreshold = 0,
  workspace,
}: StepCapsuleCollisionParams): void {
  if (!(delta > 0) || !Number.isFinite(delta)) return
  if (colliderMeshes.length === 0) {
    position.addScaledVector(velocity, delta)
    return
  }

  const ws = workspace ?? createCapsuleCollisionWorkspace()
  const halfLen = capsuleLength / 2
  const speed = velocity.length()
  const maxStep = Math.max(0.02, capsuleRadius * maxSubstepFraction)
  const substeps = Math.min(maxSubsteps, Math.max(1, Math.ceil((speed * delta) / maxStep)))
  const subDelta = delta / substeps
  const shallowSlop =
    Number.isFinite(pushBackThreshold) && pushBackThreshold > 0
      ? Math.min(pushBackThreshold, capsuleRadius * 0.5)
      : 0
  const shallowScale = Number.isFinite(pushBackDamping)
    ? Math.max(0, Math.min(1, pushBackDamping))
    : 1
  const MOTION_PUSH_EPS = 1e-9
  const STATIC_EXCESS_EPS = 1e-4
  const STATIC_PUSH_MIN = 1e-5

  for (let substep = 0; substep < substeps; substep += 1) {
    ws.prevPos.copy(position)
    ws.prevWorldSeg.start.set(ws.prevPos.x, ws.prevPos.y + halfLen, ws.prevPos.z)
    ws.prevWorldSeg.end.set(ws.prevPos.x, ws.prevPos.y - halfLen, ws.prevPos.z)

    position.addScaledVector(velocity, subDelta)

    const substepHadMotion = speed * subDelta > 1e-6
    let substepPushedNormalCount = 0
    let resolvedByConstrictionStop = false
    let iterCompletedAll = true

    for (let iter = 0; iter < maxIterations; iter += 1) {
      ws.currWorldSeg.start.set(position.x, position.y + halfLen, position.z)
      ws.currWorldSeg.end.set(position.x, position.y - halfLen, position.z)

      let bestCrossDepth = 0
      let bestEmbeddedDepth = Number.POSITIVE_INFINITY
      let bestShallowPush = 0
      let passiveNormalCount = 0
      let shallowCount = 0
      let activeShallowCount = 0
      let interiorCount = 0
      let embeddedCount = 0

      const pushInteriorPlane = (normal: THREE.Vector3, triPt: THREE.Vector3) => {
        let slot = ws.interiorPlanes[interiorCount]
        if (!slot) {
          slot = { normal: new THREE.Vector3(), triPt: new THREE.Vector3() }
          ws.interiorPlanes.push(slot)
        }
        slot.normal.copy(normal)
        slot.triPt.copy(triPt)
        interiorCount += 1
      }

      const pushShallow = (
        normal: THREE.Vector3,
        depth: number,
        isEdgeContact: boolean,
        faceNormal: THREE.Vector3,
        triPt: THREE.Vector3,
      ) => {
        if (depth <= MOTION_PUSH_EPS) return
        let slot = ws.shallowCandidates[shallowCount]
        if (!slot) {
          slot = {
            normal: new THREE.Vector3(),
            depth: 0,
            isEdgeContact: false,
            faceNormal: new THREE.Vector3(),
            triPt: new THREE.Vector3(),
          }
          ws.shallowCandidates.push(slot)
        }
        slot.normal.copy(normal)
        slot.depth = depth
        slot.isEdgeContact = isEdgeContact
        slot.faceNormal.copy(faceNormal)
        slot.triPt.copy(triPt)
        shallowCount += 1
      }

      const recordShallow = (normal: THREE.Vector3, depth: number) => {
        if (depth <= MOTION_PUSH_EPS) return
        const inwardTravel = Math.max(0, -ws.tempVec.subVectors(position, ws.prevPos).dot(normal))
        const rawMotionFix = Math.min(depth, inwardTravel)
        const motionFix = rawMotionFix > MOTION_PUSH_EPS ? rawMotionFix : 0
        const preExistingDepth = Math.max(0, depth - motionFix)
        const preExistingExcess =
          shallowSlop > STATIC_EXCESS_EPS
            ? Math.max(0, preExistingDepth - shallowSlop)
            : preExistingDepth
        const rawPreExistingPush =
          preExistingExcess > STATIC_EXCESS_EPS ? preExistingExcess * shallowScale : 0
        const preExistingPush = rawPreExistingPush > STATIC_PUSH_MIN ? rawPreExistingPush : 0

        let activeMerged = false
        for (let ai = 0; ai < activeShallowCount; ai += 1) {
          const existing = ws.activeShallowCandidates[ai]!
          if (existing.normal.dot(normal) > 0.995) {
            existing.depth = Math.max(existing.depth, depth)
            existing.preExistingDepth = Math.max(existing.preExistingDepth, preExistingDepth)
            existing.preExistingExcess = Math.max(existing.preExistingExcess, preExistingExcess)
            activeMerged = true
            break
          }
        }
        if (!activeMerged) {
          let activeSlot = ws.activeShallowCandidates[activeShallowCount]
          if (!activeSlot) {
            activeSlot = {
              normal: new THREE.Vector3(),
              depth: 0,
              preExistingDepth: 0,
              preExistingExcess: 0,
            }
            ws.activeShallowCandidates.push(activeSlot)
          }
          activeSlot.normal.copy(normal)
          activeSlot.depth = depth
          activeSlot.preExistingDepth = preExistingDepth
          activeSlot.preExistingExcess = preExistingExcess
          activeShallowCount += 1
        }

        const effectivePush = motionFix + preExistingPush
        if (effectivePush > bestShallowPush) {
          bestShallowPush = effectivePush
          ws.bestShallowNormal.copy(normal)
        } else if (
          effectivePush <= MOTION_PUSH_EPS &&
          passiveNormalCount < ws.passiveNormals.length
        ) {
          let dup = false
          for (let k = 0; k < passiveNormalCount; k += 1) {
            if (ws.passiveNormals[k]!.dot(normal) > 0.999) {
              dup = true
              break
            }
          }
          if (!dup) {
            ws.passiveNormals[passiveNormalCount]!.copy(normal)
            passiveNormalCount += 1
          }
        }
      }

      for (const mesh of colliderMeshes) {
        if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) {
          continue
        }

        const originMatrix = mesh.matrixWorld
        const originDet = originMatrix.determinant()
        if (Math.abs(originDet) < 1e-12) continue

        ws.invMatrix.copy(originMatrix).invert()
        const e = ws.invMatrix.elements
        ws.localRadiusExtent.set(
          capsuleRadius * Math.hypot(e[0]!, e[4]!, e[8]!),
          capsuleRadius * Math.hypot(e[1]!, e[5]!, e[9]!),
          capsuleRadius * Math.hypot(e[2]!, e[6]!, e[10]!),
        )

        ws.localSeg.copy(ws.currWorldSeg).applyMatrix4(ws.invMatrix)
        ws.localBbox.makeEmpty().expandByPoint(ws.localSeg.start).expandByPoint(ws.localSeg.end)
        ws.localBbox.min.sub(ws.localRadiusExtent)
        ws.localBbox.max.add(ws.localRadiusExtent)

        if (mesh.geometry.boundingBox && !mesh.geometry.boundingBox.intersectsBox(ws.localBbox))
          continue
        const boundsTree = mesh.geometry.boundsTree as MeshBVH
        const topology = getClosedSolidTopology(mesh.geometry, boundsTree, ws)
        ws.embeddedComponents.clear()

        let backSideCount = 0
        const pushBackSide = (
          capPt: THREE.Vector3,
          triPt: THREE.Vector3,
          faceNormal: THREE.Vector3,
          diff: THREE.Vector3,
          triDist: number,
          crossKind: 0 | 1 | 2,
          triIndex: number,
        ) => {
          let entry = ws.backSideCandidates[backSideCount]
          if (!entry) {
            entry = {
              capPt: new THREE.Vector3(),
              triPt: new THREE.Vector3(),
              faceNormal: new THREE.Vector3(),
              diff: new THREE.Vector3(),
              dist: 0,
              crossKind: 0,
              triIndex: 0,
            }
            ws.backSideCandidates.push(entry)
          }
          entry.capPt.copy(capPt)
          entry.triPt.copy(triPt)
          entry.faceNormal.copy(faceNormal)
          entry.diff.copy(diff)
          entry.dist = triDist
          entry.crossKind = crossKind
          entry.triIndex = triIndex
          backSideCount += 1
        }

        const recordEmbedded = (triPt: THREE.Vector3, normal: THREE.Vector3) => {
          ws.contactNormal.copy(normal)
          const depth = computePlaneExitDepth(
            position,
            halfLen,
            capsuleRadius,
            triPt,
            ws.contactNormal,
            ws.tempVec,
          )
          if (!(depth > 1e-4) || !Number.isFinite(depth)) return

          let dup = false
          for (let ei = 0; ei < embeddedCount; ei += 1) {
            const existing = ws.embeddedCandidates[ei]!
            if (
              existing.normal.dot(ws.contactNormal) > 0.999 &&
              Math.abs(existing.depth - depth) < 1e-4
            ) {
              dup = true
              break
            }
          }
          if (!dup) {
            let slot = ws.embeddedCandidates[embeddedCount]
            if (!slot) {
              slot = { normal: new THREE.Vector3(), depth: 0 }
              ws.embeddedCandidates.push(slot)
            }
            slot.normal.copy(ws.contactNormal)
            slot.depth = depth
            embeddedCount += 1
          }

          if (
            depth < bestEmbeddedDepth - 1e-5 ||
            (Math.abs(depth - bestEmbeddedDepth) <= 1e-5 &&
              ws.contactNormal.y > ws.bestEmbeddedNormal.y + 1e-5)
          ) {
            bestEmbeddedDepth = depth
            ws.bestEmbeddedNormal.copy(ws.contactNormal)
          }
        }

        const recordCross = (triPt: THREE.Vector3, normal: THREE.Vector3) => {
          ws.contactNormal.copy(normal)
          const dStart = ws.tempVec.subVectors(ws.currWorldSeg.start, triPt).dot(ws.contactNormal)
          const dEnd = ws.tempVec.subVectors(ws.currWorldSeg.end, triPt).dot(ws.contactNormal)
          const depth = capsuleRadius - Math.min(dStart, dEnd)
          if (depth > bestCrossDepth) {
            bestCrossDepth = depth
            ws.bestCrossNormal.copy(ws.contactNormal)
          }
        }

        boundsTree.shapecast({
          intersectsBounds: (box) => box.intersectsBox(ws.localBbox),
          intersectsTriangle: (tri, triangleIndex) => {
            ws.worldTri.a.copy(tri.a).applyMatrix4(originMatrix)
            ws.worldTri.b.copy(tri.b).applyMatrix4(originMatrix)
            ws.worldTri.c.copy(tri.c).applyMatrix4(originMatrix)
            ws.worldTri.needsUpdate = true

            const dist = ws.worldTri.closestPointToSegment(ws.currWorldSeg, ws.triPt, ws.capPt)
            if (!Number.isFinite(dist) || dist >= capsuleRadius) return

            ws.diff.subVectors(ws.capPt, ws.triPt)
            ws.segDir.subVectors(ws.currWorldSeg.end, ws.currWorldSeg.start)
            const segLenSq = ws.segDir.lengthSq()
            const segParam =
              segLenSq > 1e-12
                ? Math.max(
                    0,
                    Math.min(
                      1,
                      ws.tempVec.subVectors(ws.capPt, ws.currWorldSeg.start).dot(ws.segDir) /
                        segLenSq,
                    ),
                  )
                : 0.5
            ws.prevWorldSeg.at(segParam, ws.prevCapPt)

            ws.worldTri.getNormal(ws.faceNormal)
            if (originDet < 0) ws.faceNormal.negate()
            const faceNormalLenSq = ws.faceNormal.lengthSq()

            if (faceNormalLenSq > 0.5) {
              const prevStartSigned = ws.tempVec
                .subVectors(ws.prevWorldSeg.start, ws.triPt)
                .dot(ws.faceNormal)
              const prevEndSigned = ws.tempVec
                .subVectors(ws.prevWorldSeg.end, ws.triPt)
                .dot(ws.faceNormal)
              const prevSigned = ws.tempVec.subVectors(ws.prevCapPt, ws.triPt).dot(ws.faceNormal)
              const currSigned = ws.diff.dot(ws.faceNormal)

              // Only treat a plane flip as motion tunneling when the capsule segment started
              // strictly on one side of the triangle plane; if the axis started already straddling
              // the plane (e.g. a slab rebuilt around the player), pushing it out on an earlier
              // iteration must not trigger backward pull-through.
              const prevSegOnOneSide =
                (prevStartSigned > 1e-4 && prevEndSigned > 1e-4) ||
                (prevStartSigned < -1e-4 && prevEndSigned < -1e-4)
              const oppSides =
                prevSegOnOneSide &&
                ((prevSigned > 1e-4 && currSigned < 0) || (prevSigned < -1e-4 && currSigned > 0))

              let crossedTriangle = false
              if (prevSegOnOneSide && dist < 1e-5) {
                crossedTriangle = true
              } else if (oppSides) {
                const alpha = prevSigned / (prevSigned - currSigned)
                ws.worldCross.copy(ws.prevCapPt).lerp(ws.capPt, alpha)
                ws.worldTri.closestPointToPoint(ws.worldCross, ws.worldClosestToCross)
                crossedTriangle =
                  ws.worldClosestToCross.distanceToSquared(ws.worldCross) <=
                  CROSS_SURFACE_TOLERANCE_SQ
              }

              if (crossedTriangle) {
                if (prevSigned < -1e-4) {
                  pushBackSide(
                    ws.prevCapPt,
                    ws.triPt,
                    ws.faceNormal,
                    ws.diff,
                    dist,
                    1,
                    triangleIndex,
                  )
                } else {
                  const compId = topology.triComponent[triangleIndex] ?? 0
                  if (compId === 0) {
                    pushBackSide(
                      ws.prevCapPt,
                      ws.triPt,
                      ws.faceNormal,
                      ws.diff,
                      dist,
                      2,
                      triangleIndex,
                    )
                  } else {
                    recordCross(ws.triPt, ws.faceNormal)
                  }
                }
              } else if (dist < 1e-5) {
                const compId = topology.triComponent[triangleIndex] ?? 0
                if (compId > 0) ws.embeddedComponents.add(compId)
                pushInteriorPlane(ws.faceNormal, ws.triPt)
                recordEmbedded(ws.triPt, ws.faceNormal)
              } else if (currSigned < -1e-5) {
                pushBackSide(ws.capPt, ws.triPt, ws.faceNormal, ws.diff, dist, 0, triangleIndex)
              } else {
                ws.contactNormal.copy(ws.diff).multiplyScalar(1 / dist)
                const isEdgeContact = ws.contactNormal.dot(ws.faceNormal) < 1 - 1e-7
                if (!isEdgeContact) {
                  ws.contactNormal.copy(ws.faceNormal)
                  pushInteriorPlane(ws.faceNormal, ws.triPt)
                }
                pushShallow(
                  ws.contactNormal,
                  capsuleRadius - dist,
                  isEdgeContact,
                  ws.faceNormal,
                  ws.triPt,
                )
              }
            } else {
              if (dist < 1e-5) return
              ws.contactNormal.copy(ws.diff).multiplyScalar(1 / dist)
              pushShallow(ws.contactNormal, capsuleRadius - dist, false, ws.contactNormal, ws.triPt)
            }
          },
        })

        // Disambiguate back-side contacts per closed solid component (three-mesh-bvh uses
        // module scratch globals during traversal, so raycast runs outside shapecast).
        let lastProbedCompId = -1
        let lastProbedInside = false
        for (let i = 0; i < backSideCount; i += 1) {
          const c = ws.backSideCandidates[i]!
          const compId = topology.triComponent[c.triIndex] ?? 0
          let insideSolid = false
          if (compId > 0) {
            if (
              compId !== lastProbedCompId ||
              c.capPt.distanceToSquared(ws.lastProbedCapPt) > 1e-10
            ) {
              lastProbedInside = isPointInsideComponent(
                boundsTree,
                topology,
                compId,
                c.capPt,
                ws.invMatrix,
                ws,
              )
              ws.lastProbedCapPt.copy(c.capPt)
              lastProbedCompId = compId
            }
            insideSolid = lastProbedInside
          }

          if (c.crossKind === 1) {
            if (insideSolid) {
              ws.embeddedComponents.add(compId)
              recordEmbedded(c.triPt, c.faceNormal)
            } else if (
              compId === 0 &&
              isPointInsideAnyClosedComponent(colliderMeshes, c.capPt, ws)
            ) {
              // Ignore open-triangle crossings whose previous segment point started inside a
              // closed solid so flush panes cannot pull an exiting capsule back inside.
            } else {
              ws.tempVec.copy(c.faceNormal).negate()
              recordCross(c.triPt, ws.tempVec)
            }
          } else if (c.crossKind === 2) {
            if (isPointInsideAnyClosedComponent(colliderMeshes, c.capPt, ws)) {
              // Ignore open-triangle front crossings originating inside a closed solid.
            } else {
              recordCross(c.triPt, c.faceNormal)
            }
          } else if (insideSolid) {
            ws.embeddedComponents.add(compId)
            recordEmbedded(c.triPt, c.faceNormal)
          } else {
            ws.contactNormal.copy(c.diff).multiplyScalar(1 / c.dist)
            ws.tempVec.copy(c.faceNormal).negate()
            const isEdgeContact = ws.contactNormal.dot(ws.tempVec) < 1 - 1e-7
            if (!isEdgeContact) {
              ws.contactNormal.copy(ws.tempVec)
              pushInteriorPlane(ws.tempVec, c.triPt)
            }
            pushShallow(
              ws.contactNormal,
              capsuleRadius - c.dist,
              isEdgeContact,
              ws.tempVec,
              c.triPt,
            )
          }
        }

        if (bestCrossDepth <= 1e-4 && topology.componentCount > 0) {
          for (let compId = 1; compId <= topology.componentCount; compId += 1) {
            if (ws.embeddedComponents.has(compId)) continue
            if (isPointInsideComponent(boundsTree, topology, compId, position, ws.invMatrix, ws)) {
              recordClosedComponentExits(
                boundsTree,
                topology,
                compId,
                position,
                originMatrix,
                originDet,
                ws.invMatrix,
                ws,
                recordEmbedded,
              )
            }
          }
        }
      }

      for (let i = 0; i < shallowCount; i += 1) {
        const sc = ws.shallowCandidates[i]!
        if (sc.isEdgeContact) {
          let coveredByCoplanarInterior = false
          for (let j = 0; j < interiorCount; j += 1) {
            const plane = ws.interiorPlanes[j]!
            if (
              plane.normal.dot(sc.faceNormal) > 0.999 &&
              Math.abs(ws.tempVec.subVectors(sc.triPt, plane.triPt).dot(plane.normal)) <= 1e-3
            ) {
              coveredByCoplanarInterior = true
              break
            }
          }
          if (coveredByCoplanarInterior) continue
        }
        recordShallow(sc.normal, sc.depth)
      }

      let bestDepth = 0
      let resolvedEmbedded = false
      let wedgeKillNormalA: THREE.Vector3 | null = null
      let wedgeKillNormalB: THREE.Vector3 | null = null
      if (bestCrossDepth > STATIC_EXCESS_EPS) {
        bestDepth = bestCrossDepth
        ws.bestNormal.copy(ws.bestCrossNormal)
      } else if (Number.isFinite(bestEmbeddedDepth) && bestEmbeddedDepth > STATIC_EXCESS_EPS) {
        bestDepth = bestEmbeddedDepth
        ws.bestNormal.copy(ws.bestEmbeddedNormal)
        resolvedEmbedded = true
        ws.candPos.copy(position).addScaledVector(ws.bestNormal, bestDepth)
        if (findCapsuleBlocker(colliderMeshes, ws.candPos, halfLen, capsuleRadius, ws)) {
          const clearDist = resolveOverlappingEmbeddedExit(
            position,
            halfLen,
            capsuleRadius,
            colliderMeshes,
            ws.embeddedCandidates,
            embeddedCount,
            ws,
          )
          if (clearDist > STATIC_EXCESS_EPS) {
            bestDepth = clearDist
            ws.bestNormal.copy(ws.bestClearOffset).multiplyScalar(1 / clearDist)
          }
        }
      } else if (activeShallowCount > 0) {
        // Stage 1: Exact 2-plane wedge separation for opposing corridor walls without jumping walls.
        let bestWedgeDist = Number.POSITIVE_INFINITY
        for (let i = 0; i < activeShallowCount; i += 1) {
          const a = ws.activeShallowCandidates[i]!
          for (let j = i + 1; j < activeShallowCount; j += 1) {
            const b = ws.activeShallowCandidates[j]!
            const wLen = tryComputeWedgeSeparation(
              position,
              halfLen,
              capsuleRadius,
              colliderMeshes,
              a.normal,
              a.depth,
              b.normal,
              b.depth,
              ws,
              ws.tempVec,
            )
            if (wLen > 0 && wLen < bestWedgeDist) {
              bestWedgeDist = wLen
              ws.wedgeOffset.copy(ws.tempVec)
              wedgeKillNormalA = a.normal
              wedgeKillNormalB = b.normal
            }
          }
          for (let p = 0; p < substepPushedNormalCount; p += 1) {
            const prevN = ws.substepPushedNormals[p]!
            const wLen = tryComputeWedgeSeparation(
              position,
              halfLen,
              capsuleRadius,
              colliderMeshes,
              a.normal,
              a.depth,
              prevN,
              0,
              ws,
              ws.tempVec,
            )
            if (wLen > 0 && wLen < bestWedgeDist) {
              bestWedgeDist = wLen
              ws.wedgeOffset.copy(ws.tempVec)
              wedgeKillNormalA = a.normal
              wedgeKillNormalB = prevN
            }
          }
        }

        if (Number.isFinite(bestWedgeDist)) {
          bestDepth = bestWedgeDist
          ws.bestNormal.copy(ws.wedgeOffset).multiplyScalar(1 / bestWedgeDist)
        } else {
          // Stage 2: Detect opposing/blocked pinches, gated by whether `ws.prevPos` was already trapped.
          let shallowPinched = false
          for (let i = 0; i < activeShallowCount && !shallowPinched; i += 1) {
            const a = ws.activeShallowCandidates[i]!
            if (a.depth <= SHALLOW_PINCH_DEPTH_EPS) continue
            for (let j = i + 1; j < activeShallowCount; j += 1) {
              const b = ws.activeShallowCandidates[j]!
              if (b.depth <= SHALLOW_PINCH_DEPTH_EPS) continue
              if (a.normal.dot(b.normal) < SHALLOW_PINCH_OPPOSING_DOT) {
                shallowPinched = true
                break
              }
            }
            if (shallowPinched) break
            for (let p = 0; p < substepPushedNormalCount; p += 1) {
              if (a.normal.dot(ws.substepPushedNormals[p]!) < SHALLOW_PINCH_OPPOSING_DOT) {
                shallowPinched = true
                break
              }
            }
          }

          if (!shallowPinched) {
            for (let i = 0; i < activeShallowCount; i += 1) {
              const sc = ws.activeShallowCandidates[i]!
              if (sc.preExistingExcess <= STATIC_EXCESS_EPS) continue
              ws.candPos.copy(position).addScaledVector(sc.normal, sc.depth)
              if (
                isPositionPinchedOrEmbedded(
                  colliderMeshes,
                  ws.candPos,
                  halfLen,
                  capsuleRadius,
                  ws,
                  sc.normal,
                )
              ) {
                shallowPinched = true
                break
              }
            }
          }

          if (shallowPinched) {
            if (
              substepHadMotion &&
              !isPositionPinchedOrEmbedded(colliderMeshes, ws.prevPos, halfLen, capsuleRadius, ws)
            ) {
              bisectBackToNonPinched(
                ws.prevPos,
                position,
                halfLen,
                capsuleRadius,
                colliderMeshes,
                ws,
                ws.bisectTarget,
              )
              ws.tempVec.subVectors(position, ws.prevPos)
              const moveLen = ws.tempVec.length()
              if (moveLen > 1e-9) {
                ws.tempVec.multiplyScalar(-1 / moveLen)
                const intoMove = velocity.dot(ws.tempVec)
                if (intoMove < 0) velocity.addScaledVector(ws.tempVec, -intoMove)
              }
              for (let i = 0; i < activeShallowCount; i += 1) {
                const n = ws.activeShallowCandidates[i]!.normal
                const intoWall = velocity.dot(n)
                if (intoWall < 0) velocity.addScaledVector(n, -intoWall)
              }
              position.copy(ws.bisectTarget)
              resolvedByConstrictionStop = true
              iterCompletedAll = false
              break
            }

            const clearDist = resolveOverlappingEmbeddedExit(
              position,
              halfLen,
              capsuleRadius,
              colliderMeshes,
              ws.activeShallowCandidates,
              activeShallowCount,
              ws,
              true,
            )
            if (clearDist > STATIC_EXCESS_EPS) {
              bestDepth = clearDist
              ws.bestNormal.copy(ws.bestClearOffset).multiplyScalar(1 / clearDist)
              resolvedEmbedded = true
            }
          }

          // Stage 3: Standard shallow push fallback.
          if (bestDepth <= MOTION_PUSH_EPS && bestShallowPush > MOTION_PUSH_EPS) {
            bestDepth = bestShallowPush
            ws.bestNormal.copy(ws.bestShallowNormal)
            let dup = false
            for (let p = 0; p < substepPushedNormalCount; p += 1) {
              if (ws.substepPushedNormals[p]!.dot(ws.bestNormal) > 0.995) {
                dup = true
                break
              }
            }
            if (!dup && substepPushedNormalCount < ws.substepPushedNormals.length) {
              ws.substepPushedNormals[substepPushedNormalCount]!.copy(ws.bestNormal)
              substepPushedNormalCount += 1
            }
          }
        }
      }
      if (bestDepth <= MOTION_PUSH_EPS) {
        for (let k = 0; k < passiveNormalCount; k += 1) {
          const n = ws.passiveNormals[k]!
          const intoVel = velocity.dot(n)
          if (intoVel < 0) velocity.addScaledVector(n, -intoVel)
        }
        iterCompletedAll = false
        break
      }

      position.addScaledVector(ws.bestNormal, bestDepth)
      if (resolvedEmbedded) {
        ws.prevPos.addScaledVector(ws.bestNormal, bestDepth)
        ws.prevWorldSeg.start.addScaledVector(ws.bestNormal, bestDepth)
        ws.prevWorldSeg.end.addScaledVector(ws.bestNormal, bestDepth)
      }
      const intoSurfaceVel = velocity.dot(ws.bestNormal)
      if (intoSurfaceVel < 0) {
        velocity.addScaledVector(ws.bestNormal, -intoSurfaceVel)
      }
      if (wedgeKillNormalA) {
        const intoA = velocity.dot(wedgeKillNormalA)
        if (intoA < 0) velocity.addScaledVector(wedgeKillNormalA, -intoA)
      }
      if (wedgeKillNormalB) {
        const intoB = velocity.dot(wedgeKillNormalB)
        if (intoB < 0) velocity.addScaledVector(wedgeKillNormalB, -intoB)
      }
    }

    if (
      iterCompletedAll &&
      substepHadMotion &&
      !resolvedByConstrictionStop &&
      isPositionPinchedOrEmbedded(colliderMeshes, position, halfLen, capsuleRadius, ws) &&
      !isPositionPinchedOrEmbedded(colliderMeshes, ws.prevPos, halfLen, capsuleRadius, ws)
    ) {
      ws.tempVec.subVectors(position, ws.prevPos)
      const moveLen = ws.tempVec.length()
      if (moveLen > 1e-9) {
        ws.tempVec.multiplyScalar(-1 / moveLen)
        const intoMove = velocity.dot(ws.tempVec)
        if (intoMove < 0) velocity.addScaledVector(ws.tempVec, -intoMove)
      }
      bisectBackToNonPinched(
        ws.prevPos,
        position,
        halfLen,
        capsuleRadius,
        colliderMeshes,
        ws,
        ws.bisectTarget,
      )
      position.copy(ws.bisectTarget)
    }
  }
}
