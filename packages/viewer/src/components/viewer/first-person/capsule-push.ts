import type * as THREE from 'three'
import {
  bisectBackToNonPinched,
  findCapsuleBlocker,
  isPositionPinchedOrEmbedded,
  SHALLOW_PINCH_OPPOSING_DOT,
  tryComputeWedgeSeparation,
} from './capsule-clearance'
import { type CapsuleStep, MOTION_PUSH_EPS, STATIC_EXCESS_EPS } from './capsule-contacts'
import { resolveOverlappingEmbeddedExit } from './embedded-capsule-exit'

const SHALLOW_PINCH_DEPTH_EPS = 1e-4

/** Takes out of a velocity what of it goes against `normal`. */
export function stopInto(velocity: THREE.Vector3, normal: THREE.Vector3) {
  const into = velocity.dot(normal)
  if (into < 0) velocity.addScaledVector(normal, -into)
}

/** Whether the capsule is stuck where it is, and was not before this substep moved it. */
function hasRunAground({ ws, colliderMeshes, halfLen, capsuleRadius, hadMotion }: CapsuleStep) {
  return (
    hadMotion &&
    !isPositionPinchedOrEmbedded(colliderMeshes, ws.prevPos, halfLen, capsuleRadius, ws)
  )
}

/** Goes back along the way of this substep to the last place with room, and stops going that way. */
function backOut({ ws, position, velocity, colliderMeshes, halfLen, capsuleRadius }: CapsuleStep) {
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
  if (moveLen > 1e-9) stopInto(velocity, ws.tempVec.multiplyScalar(-1 / moveLen))
  position.copy(ws.bisectTarget)
}

/** After the last iteration: a capsule that is still stuck goes back to where it had room. */
export function leaveConstriction(step: CapsuleStep) {
  const { ws, position, colliderMeshes, halfLen, capsuleRadius, hadMotion } = step
  if (!hadMotion) return
  if (!isPositionPinchedOrEmbedded(colliderMeshes, position, halfLen, capsuleRadius, ws)) return
  if (hasRunAground(step)) backOut(step)
}

/** Moves the capsule by `depth` along `ws.bestNormal`. Out of a solid, its start moves with it. */
function push({ ws, position, velocity }: CapsuleStep, depth: number, outOfSolid: boolean) {
  position.addScaledVector(ws.bestNormal, depth)
  if (outOfSolid) {
    ws.prevPos.addScaledVector(ws.bestNormal, depth)
    ws.prevWorldSeg.start.addScaledVector(ws.bestNormal, depth)
    ws.prevWorldSeg.end.addScaledVector(ws.bestNormal, depth)
  }
  stopInto(velocity, ws.bestNormal)
}

/**
 * The nearest way out past everything that overlaps, as `ws.bestNormal`. Returns how far it is, and
 * 0 without one.
 */
function findClearExit(
  { ws, position, halfLen, capsuleRadius, colliderMeshes }: CapsuleStep,
  candidates: ReadonlyArray<{ normal: THREE.Vector3; depth: number }>,
  count: number,
  seedOrigin: boolean,
): number {
  const distance = resolveOverlappingEmbeddedExit(
    position,
    halfLen,
    capsuleRadius,
    colliderMeshes,
    candidates,
    count,
    ws,
    seedOrigin,
  )
  if (!(distance > STATIC_EXCESS_EPS)) return 0
  ws.bestNormal.copy(ws.bestClearOffset).multiplyScalar(1 / distance)
  return distance
}

function pushOutOfSolid(step: CapsuleStep) {
  const { ws, position, colliderMeshes, halfLen, capsuleRadius } = step
  let depth = step.bestEmbeddedDepth
  ws.bestNormal.copy(ws.bestEmbeddedNormal)
  ws.candPos.copy(position).addScaledVector(ws.bestNormal, depth)
  if (findCapsuleBlocker(colliderMeshes, ws.candPos, halfLen, capsuleRadius, ws))
    depth = findClearExit(step, ws.embeddedCandidates, step.embeddedCount, false) || depth
  push(step, depth, true)
}

/** Exact separation from two planes at once, for opposing corridor walls, without jumping them. */
function pushOutOfWedge(step: CapsuleStep): boolean {
  const { ws, position, velocity, colliderMeshes, halfLen, capsuleRadius } = step
  let distance = Number.POSITIVE_INFINITY
  let normalA: THREE.Vector3 | undefined
  let normalB: THREE.Vector3 | undefined
  const others = step.activeShallowCount + step.pushedNormalCount
  for (let i = 0; i < step.activeShallowCount; i += 1) {
    const a = ws.activeShallowCandidates[i]!
    // Against each later contact, and then against each plane that this substep was pushed off.
    for (let j = i + 1; j < others; j += 1) {
      const b = ws.activeShallowCandidates[j]
      const isContact = j < step.activeShallowCount
      const normal = isContact ? b!.normal : ws.substepPushedNormals[j - step.activeShallowCount]!
      const length = tryComputeWedgeSeparation(
        position,
        halfLen,
        capsuleRadius,
        colliderMeshes,
        a.normal,
        a.depth,
        normal,
        isContact ? b!.depth : 0,
        ws,
        ws.tempVec,
      )
      if (length > 0 && length < distance) {
        distance = length
        ws.wedgeOffset.copy(ws.tempVec)
        normalA = a.normal
        normalB = normal
      }
    }
  }
  if (!normalA || !normalB) return false
  ws.bestNormal.copy(ws.wedgeOffset).multiplyScalar(1 / distance)
  push(step, distance, false)
  stopInto(velocity, normalA)
  stopInto(velocity, normalB)
  return true
}

/** Whether two walls hold the capsule between them, or the way out of one leads into another. */
function isPinched(step: CapsuleStep): boolean {
  const { ws, position, colliderMeshes, halfLen, capsuleRadius } = step
  for (let i = 0; i < step.activeShallowCount; i += 1) {
    const a = ws.activeShallowCandidates[i]!
    if (a.depth <= SHALLOW_PINCH_DEPTH_EPS) continue
    for (let j = i + 1; j < step.activeShallowCount; j += 1) {
      const b = ws.activeShallowCandidates[j]!
      if (b.depth <= SHALLOW_PINCH_DEPTH_EPS) continue
      if (a.normal.dot(b.normal) < SHALLOW_PINCH_OPPOSING_DOT) return true
    }
    for (let p = 0; p < step.pushedNormalCount; p += 1)
      if (a.normal.dot(ws.substepPushedNormals[p]!) < SHALLOW_PINCH_OPPOSING_DOT) return true
  }
  for (let i = 0; i < step.activeShallowCount; i += 1) {
    const { normal, depth, preExistingExcess } = ws.activeShallowCandidates[i]!
    if (preExistingExcess <= STATIC_EXCESS_EPS) continue
    ws.candPos.copy(position).addScaledVector(normal, depth)
    if (isPositionPinchedOrEmbedded(colliderMeshes, ws.candPos, halfLen, capsuleRadius, ws, normal))
      return true
  }
  return false
}

/** Remembers a plane that this substep was pushed off, for the corridors that it makes with others. */
function rememberPush(step: CapsuleStep) {
  const { substepPushedNormals, bestNormal } = step.ws
  for (let p = 0; p < step.pushedNormalCount; p += 1)
    if (substepPushedNormals[p]!.dot(bestNormal) > 0.995) return
  if (step.pushedNormalCount >= substepPushedNormals.length) return
  substepPushedNormals[step.pushedNormalCount]!.copy(bestNormal)
  step.pushedNormalCount += 1
}

function resolveShallow(step: CapsuleStep): boolean {
  const { ws, velocity } = step
  if (pushOutOfWedge(step)) return true
  if (isPinched(step)) {
    if (hasRunAground(step)) {
      backOut(step)
      for (let i = 0; i < step.activeShallowCount; i += 1)
        stopInto(velocity, ws.activeShallowCandidates[i]!.normal)
      return false
    }
    const distance = findClearExit(step, ws.activeShallowCandidates, step.activeShallowCount, true)
    if (distance > 0) {
      push(step, distance, true)
      return true
    }
  }
  if (step.bestShallowPush <= MOTION_PUSH_EPS) return rest(step)
  ws.bestNormal.copy(ws.bestShallowNormal)
  rememberPush(step)
  push(step, step.bestShallowPush, false)
  return true
}

/** Nothing pushes: the capsule only stops going into what it leans on. */
function rest({ ws, velocity, passiveNormalCount }: CapsuleStep): false {
  for (let k = 0; k < passiveNormalCount; k += 1) stopInto(velocity, ws.passiveNormals[k]!)
  return false
}

/**
 * Answers the contacts of an iteration, the worst kind first: back through what was crossed, out of
 * what the capsule stands in, off what it leans on. True when that moved it, and it has to look again.
 */
export function resolveContacts(step: CapsuleStep): boolean {
  const { ws, bestCrossDepth, bestEmbeddedDepth } = step
  if (bestCrossDepth > STATIC_EXCESS_EPS) {
    ws.bestNormal.copy(ws.bestCrossNormal)
    push(step, bestCrossDepth, false)
    return true
  }
  if (Number.isFinite(bestEmbeddedDepth) && bestEmbeddedDepth > STATIC_EXCESS_EPS) {
    pushOutOfSolid(step)
    return true
  }
  return step.activeShallowCount > 0 ? resolveShallow(step) : rest(step)
}
