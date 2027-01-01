import * as THREE from 'three'
import type { CapsuleCollisionWorkspace } from './capsule-collision-workspace'
import { computePlaneExitDepth } from './embedded-capsule-exit'

export const MOTION_PUSH_EPS = 1e-9
export const STATIC_EXCESS_EPS = 1e-4
const STATIC_PUSH_MIN = 1e-5

/**
 * One call of the capsule step: what moves, and what its current iteration has touched. The contacts
 * are in the pools of `ws`, and the counts here say how much of each pool is in use.
 */
export interface CapsuleStep {
  readonly ws: CapsuleCollisionWorkspace
  readonly position: THREE.Vector3
  readonly velocity: THREE.Vector3
  readonly colliderMeshes: readonly THREE.Mesh[]
  readonly capsuleRadius: number
  readonly halfLen: number
  readonly shallowSlop: number
  readonly shallowScale: number
  /** Of the substep. */
  hadMotion: boolean
  pushedNormalCount: number
  /** Of the iteration. */
  bestCrossDepth: number
  bestEmbeddedDepth: number
  bestShallowPush: number
  passiveNormalCount: number
  shallowCount: number
  activeShallowCount: number
  interiorCount: number
  embeddedCount: number
  /** Of the mesh that is looked at. */
  backSideCount: number
}

/** Nothing is touched yet, at the start of an iteration. */
export function clearContacts(step: CapsuleStep) {
  step.bestCrossDepth = 0
  step.bestEmbeddedDepth = Number.POSITIVE_INFINITY
  step.bestShallowPush = 0
  step.passiveNormalCount = 0
  step.shallowCount = 0
  step.activeShallowCount = 0
  step.interiorCount = 0
  step.embeddedCount = 0
}

/** A plane that the capsule touches inside a triangle, and not at its edge. */
export function pushInteriorPlane(step: CapsuleStep, normal: THREE.Vector3, triPt: THREE.Vector3) {
  const { interiorPlanes } = step.ws
  let slot = interiorPlanes[step.interiorCount]
  if (!slot) {
    slot = { normal: new THREE.Vector3(), triPt: new THREE.Vector3() }
    interiorPlanes.push(slot)
  }
  slot.normal.copy(normal)
  slot.triPt.copy(triPt)
  step.interiorCount += 1
}

export function pushShallow(
  step: CapsuleStep,
  normal: THREE.Vector3,
  depth: number,
  isEdgeContact: boolean,
  faceNormal: THREE.Vector3,
  triPt: THREE.Vector3,
) {
  if (depth <= MOTION_PUSH_EPS) return
  const { shallowCandidates } = step.ws
  let slot = shallowCandidates[step.shallowCount]
  if (!slot) {
    slot = {
      normal: new THREE.Vector3(),
      depth: 0,
      isEdgeContact: false,
      faceNormal: new THREE.Vector3(),
      triPt: new THREE.Vector3(),
    }
    shallowCandidates.push(slot)
  }
  slot.normal.copy(normal)
  slot.depth = depth
  slot.isEdgeContact = isEdgeContact
  slot.faceNormal.copy(faceNormal)
  slot.triPt.copy(triPt)
  step.shallowCount += 1
}

/** A contact from behind, told apart once the traversal of the mesh has ended. */
export function pushBackSide(
  step: CapsuleStep,
  capPt: THREE.Vector3,
  dist: number,
  crossKind: 0 | 1 | 2,
  triIndex: number,
) {
  const { ws } = step
  let entry = ws.backSideCandidates[step.backSideCount]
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
  entry.triPt.copy(ws.triPt)
  entry.faceNormal.copy(ws.faceNormal)
  entry.diff.copy(ws.diff)
  entry.dist = dist
  entry.crossKind = crossKind
  entry.triIndex = triIndex
  step.backSideCount += 1
}

/** The capsule stands in a solid, and this plane is one way out of it. */
export function recordEmbedded(step: CapsuleStep, triPt: THREE.Vector3, normal: THREE.Vector3) {
  const { ws, position, halfLen, capsuleRadius } = step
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
  for (let i = 0; i < step.embeddedCount; i += 1) {
    const existing = ws.embeddedCandidates[i]!
    if (existing.normal.dot(ws.contactNormal) > 0.999 && Math.abs(existing.depth - depth) < 1e-4) {
      dup = true
      break
    }
  }
  if (!dup) {
    let slot = ws.embeddedCandidates[step.embeddedCount]
    if (!slot) {
      slot = { normal: new THREE.Vector3(), depth: 0 }
      ws.embeddedCandidates.push(slot)
    }
    slot.normal.copy(ws.contactNormal)
    slot.depth = depth
    step.embeddedCount += 1
  }

  if (
    depth < step.bestEmbeddedDepth - 1e-5 ||
    (Math.abs(depth - step.bestEmbeddedDepth) <= 1e-5 &&
      ws.contactNormal.y > ws.bestEmbeddedNormal.y + 1e-5)
  ) {
    step.bestEmbeddedDepth = depth
    ws.bestEmbeddedNormal.copy(ws.contactNormal)
  }
}

/** The capsule went through this triangle on its way, and goes back to the side it came from. */
export function recordCross(step: CapsuleStep, triPt: THREE.Vector3, normal: THREE.Vector3) {
  const { ws } = step
  ws.contactNormal.copy(normal)
  const dStart = ws.tempVec.subVectors(ws.currWorldSeg.start, triPt).dot(ws.contactNormal)
  const dEnd = ws.tempVec.subVectors(ws.currWorldSeg.end, triPt).dot(ws.contactNormal)
  const depth = step.capsuleRadius - Math.min(dStart, dEnd)
  if (depth > step.bestCrossDepth) {
    step.bestCrossDepth = depth
    ws.bestCrossNormal.copy(ws.contactNormal)
  }
}

/** Splits a shallow contact into what this substep's own travel caused and what was there before. */
function recordShallow(step: CapsuleStep, normal: THREE.Vector3, depth: number) {
  if (depth <= MOTION_PUSH_EPS) return
  const { ws, shallowSlop } = step
  const inwardTravel = Math.max(0, -ws.tempVec.subVectors(step.position, ws.prevPos).dot(normal))
  const rawMotionFix = Math.min(depth, inwardTravel)
  const motionFix = rawMotionFix > MOTION_PUSH_EPS ? rawMotionFix : 0
  const preExistingDepth = Math.max(0, depth - motionFix)
  const preExistingExcess =
    shallowSlop > STATIC_EXCESS_EPS ? Math.max(0, preExistingDepth - shallowSlop) : preExistingDepth
  const rawPreExistingPush =
    preExistingExcess > STATIC_EXCESS_EPS ? preExistingExcess * step.shallowScale : 0
  const preExistingPush = rawPreExistingPush > STATIC_PUSH_MIN ? rawPreExistingPush : 0

  let merged = false
  for (let i = 0; i < step.activeShallowCount; i += 1) {
    const existing = ws.activeShallowCandidates[i]!
    if (existing.normal.dot(normal) > 0.995) {
      existing.depth = Math.max(existing.depth, depth)
      existing.preExistingDepth = Math.max(existing.preExistingDepth, preExistingDepth)
      existing.preExistingExcess = Math.max(existing.preExistingExcess, preExistingExcess)
      merged = true
      break
    }
  }
  if (!merged) {
    let slot = ws.activeShallowCandidates[step.activeShallowCount]
    if (!slot) {
      slot = { normal: new THREE.Vector3(), depth: 0, preExistingDepth: 0, preExistingExcess: 0 }
      ws.activeShallowCandidates.push(slot)
    }
    slot.normal.copy(normal)
    slot.depth = depth
    slot.preExistingDepth = preExistingDepth
    slot.preExistingExcess = preExistingExcess
    step.activeShallowCount += 1
  }

  const effectivePush = motionFix + preExistingPush
  if (effectivePush > step.bestShallowPush) {
    step.bestShallowPush = effectivePush
    ws.bestShallowNormal.copy(normal)
  } else if (
    effectivePush <= MOTION_PUSH_EPS &&
    step.passiveNormalCount < ws.passiveNormals.length
  ) {
    for (let k = 0; k < step.passiveNormalCount; k += 1)
      if (ws.passiveNormals[k]!.dot(normal) > 0.999) return
    ws.passiveNormals[step.passiveNormalCount]!.copy(normal)
    step.passiveNormalCount += 1
  }
}

/** Weighs the shallow contacts, without the edges between two triangles of one plane. */
export function weighShallowContacts(step: CapsuleStep) {
  const { ws } = step
  for (let i = 0; i < step.shallowCount; i += 1) {
    const sc = ws.shallowCandidates[i]!
    if (sc.isEdgeContact) {
      let coveredByCoplanarInterior = false
      for (let j = 0; j < step.interiorCount; j += 1) {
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
    recordShallow(step, sc.normal, sc.depth)
  }
}
