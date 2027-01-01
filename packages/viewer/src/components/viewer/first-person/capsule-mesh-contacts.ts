import type * as THREE from 'three'
import type { MeshBVH } from 'three-mesh-bvh'
import {
  type CapsuleStep,
  pushBackSide,
  pushInteriorPlane,
  pushShallow,
  recordCross,
  recordEmbedded,
} from './capsule-contacts'
import { isPointInsideAnyClosedComponent, isPointInsideComponent } from './closed-solid-containment'
import { type ClosedSolidTopology, getClosedSolidTopology } from './closed-solid-topology'
import { recordClosedComponentExits } from './embedded-capsule-exit'

const CROSS_SURFACE_TOLERANCE_SQ = 1e-4

/** Records all that the capsule touches of one mesh, where it stands now. */
export function collectMeshContacts(step: CapsuleStep, mesh: THREE.Mesh) {
  if (!(mesh.visible && mesh.geometry.boundsTree) || mesh.userData.excludeCollisionCheck) return
  const { ws, capsuleRadius } = step
  const originMatrix = mesh.matrixWorld
  const originDet = originMatrix.determinant()
  if (Math.abs(originDet) < 1e-12) return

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
  if (mesh.geometry.boundingBox && !mesh.geometry.boundingBox.intersectsBox(ws.localBbox)) return

  const boundsTree = mesh.geometry.boundsTree as MeshBVH
  const topology = getClosedSolidTopology(mesh.geometry, boundsTree, ws)
  ws.embeddedComponents.clear()
  step.backSideCount = 0

  boundsTree.shapecast({
    intersectsBounds: (box) => box.intersectsBox(ws.localBbox),
    intersectsTriangle: (tri, triangleIndex) => {
      ws.worldTri.a.copy(tri.a).applyMatrix4(originMatrix)
      ws.worldTri.b.copy(tri.b).applyMatrix4(originMatrix)
      ws.worldTri.c.copy(tri.c).applyMatrix4(originMatrix)
      ws.worldTri.needsUpdate = true
      touchTriangle(step, topology, triangleIndex, originDet < 0)
    },
  })
  // three-mesh-bvh uses module scratch globals during traversal, so the raycasts that tell the
  // inside of a solid run outside shapecast.
  settleBackSides(step, boundsTree, topology)

  if (step.bestCrossDepth > 1e-4) return
  const { position } = step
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
        (triPt, normal) => recordEmbedded(step, triPt, normal),
      )
    }
  }
}

/** What the triangle in `ws.worldTri` is to the capsule: crossed, around it, behind it or beside it. */
function touchTriangle(
  step: CapsuleStep,
  topology: ClosedSolidTopology,
  triangleIndex: number,
  mirrored: boolean,
) {
  const { ws, capsuleRadius } = step
  const dist = ws.worldTri.closestPointToSegment(ws.currWorldSeg, ws.triPt, ws.capPt)
  if (!Number.isFinite(dist) || dist >= capsuleRadius) return

  ws.diff.subVectors(ws.capPt, ws.triPt)
  ws.segDir.subVectors(ws.currWorldSeg.end, ws.currWorldSeg.start)
  const segLenSq = ws.segDir.lengthSq()
  const along =
    segLenSq > 1e-12
      ? ws.tempVec.subVectors(ws.capPt, ws.currWorldSeg.start).dot(ws.segDir) / segLenSq
      : 0.5
  ws.prevWorldSeg.at(Math.max(0, Math.min(1, along)), ws.prevCapPt)

  ws.worldTri.getNormal(ws.faceNormal)
  if (mirrored) ws.faceNormal.negate()
  if (!(ws.faceNormal.lengthSq() > 0.5)) {
    if (dist < 1e-5) return
    ws.contactNormal.copy(ws.diff).multiplyScalar(1 / dist)
    pushShallow(step, ws.contactNormal, capsuleRadius - dist, false, ws.contactNormal, ws.triPt)
    return
  }

  const prevSigned = ws.tempVec.subVectors(ws.prevCapPt, ws.triPt).dot(ws.faceNormal)
  const currSigned = ws.diff.dot(ws.faceNormal)
  if (crossesTriangle(step, dist, prevSigned, currSigned)) {
    if (prevSigned < -1e-4) pushBackSide(step, ws.prevCapPt, dist, 1, triangleIndex)
    else if ((topology.triComponent[triangleIndex] ?? 0) === 0)
      pushBackSide(step, ws.prevCapPt, dist, 2, triangleIndex)
    else recordCross(step, ws.triPt, ws.faceNormal)
  } else if (dist < 1e-5) {
    const compId = topology.triComponent[triangleIndex] ?? 0
    if (compId > 0) ws.embeddedComponents.add(compId)
    pushInteriorPlane(step, ws.faceNormal, ws.triPt)
    recordEmbedded(step, ws.triPt, ws.faceNormal)
  } else if (currSigned < -1e-5) {
    pushBackSide(step, ws.capPt, dist, 0, triangleIndex)
  } else {
    touchShallow(step, ws.diff, dist, ws.faceNormal, ws.triPt)
  }
}

/**
 * Whether the motion of this substep took the capsule through the plane of the triangle, inside it.
 * Only when the capsule's segment began strictly on one side of the plane: one that straddled it
 * already (a slab rebuilt around the player) was pushed out by an earlier iteration, and that must
 * not pull it back through.
 */
function crossesTriangle(
  { ws }: CapsuleStep,
  dist: number,
  prevSigned: number,
  currSigned: number,
): boolean {
  const start = ws.tempVec.subVectors(ws.prevWorldSeg.start, ws.triPt).dot(ws.faceNormal)
  const end = ws.tempVec.subVectors(ws.prevWorldSeg.end, ws.triPt).dot(ws.faceNormal)
  const beganOnOneSide = (start > 1e-4 && end > 1e-4) || (start < -1e-4 && end < -1e-4)
  if (!beganOnOneSide) return false
  if (dist < 1e-5) return true
  if (!((prevSigned > 1e-4 && currSigned < 0) || (prevSigned < -1e-4 && currSigned > 0)))
    return false
  const alpha = prevSigned / (prevSigned - currSigned)
  ws.worldCross.copy(ws.prevCapPt).lerp(ws.capPt, alpha)
  ws.worldTri.closestPointToPoint(ws.worldCross, ws.worldClosestToCross)
  return ws.worldClosestToCross.distanceToSquared(ws.worldCross) <= CROSS_SURFACE_TOLERANCE_SQ
}

/** A contact on the side that `faceNormal` looks to: with the plane itself, or with an edge. */
function touchShallow(
  step: CapsuleStep,
  diff: THREE.Vector3,
  dist: number,
  faceNormal: THREE.Vector3,
  triPt: THREE.Vector3,
) {
  const { contactNormal } = step.ws
  contactNormal.copy(diff).multiplyScalar(1 / dist)
  const isEdgeContact = contactNormal.dot(faceNormal) < 1 - 1e-7
  if (!isEdgeContact) {
    contactNormal.copy(faceNormal)
    pushInteriorPlane(step, faceNormal, triPt)
  }
  pushShallow(step, contactNormal, step.capsuleRadius - dist, isEdgeContact, faceNormal, triPt)
}

/** Tells the contacts from behind apart, by the closed solid that each of them is or is not in. */
function settleBackSides(step: CapsuleStep, boundsTree: MeshBVH, topology: ClosedSolidTopology) {
  const { ws, colliderMeshes } = step
  let lastProbedCompId = -1
  let lastProbedInside = false
  for (let i = 0; i < step.backSideCount; i += 1) {
    const c = ws.backSideCandidates[i]!
    const compId = topology.triComponent[c.triIndex] ?? 0
    let insideSolid = false
    if (compId > 0) {
      if (compId !== lastProbedCompId || c.capPt.distanceToSquared(ws.lastProbedCapPt) > 1e-10) {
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

    if (c.crossKind !== 2 && insideSolid) {
      ws.embeddedComponents.add(compId)
      recordEmbedded(step, c.triPt, c.faceNormal)
    } else if (c.crossKind === 0) {
      ws.tempVec.copy(c.faceNormal).negate()
      touchShallow(step, c.diff, c.dist, ws.tempVec, c.triPt)
    } else {
      // A crossing of an open triangle that began inside a closed solid is no crossing, so that a
      // flush pane cannot pull a capsule back in on its way out.
      const open = c.crossKind === 2 || compId === 0
      if (open && isPointInsideAnyClosedComponent(colliderMeshes, c.capPt, ws)) continue
      ws.tempVec.copy(c.faceNormal)
      if (c.crossKind === 1) ws.tempVec.negate()
      recordCross(step, c.triPt, ws.tempVec)
    }
  }
}
