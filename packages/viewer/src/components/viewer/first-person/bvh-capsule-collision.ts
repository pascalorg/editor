import type * as THREE from 'three'
import {
  type CapsuleCollisionWorkspace,
  createCapsuleCollisionWorkspace,
} from './capsule-collision-workspace'
import { type CapsuleStep, clearContacts, weighShallowContacts } from './capsule-contacts'
import { collectMeshContacts } from './capsule-mesh-contacts'
import { leaveConstriction, resolveContacts } from './capsule-push'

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
  const step: CapsuleStep = {
    ws,
    position,
    velocity,
    colliderMeshes,
    capsuleRadius,
    halfLen,
    shallowSlop,
    shallowScale,
    hadMotion: speed * subDelta > 1e-6,
    pushedNormalCount: 0,
    bestCrossDepth: 0,
    bestEmbeddedDepth: Number.POSITIVE_INFINITY,
    bestShallowPush: 0,
    passiveNormalCount: 0,
    shallowCount: 0,
    activeShallowCount: 0,
    interiorCount: 0,
    embeddedCount: 0,
    backSideCount: 0,
  }

  for (let substep = 0; substep < substeps; substep += 1) {
    ws.prevPos.copy(position)
    ws.prevWorldSeg.start.set(ws.prevPos.x, ws.prevPos.y + halfLen, ws.prevPos.z)
    ws.prevWorldSeg.end.set(ws.prevPos.x, ws.prevPos.y - halfLen, ws.prevPos.z)
    position.addScaledVector(velocity, subDelta)
    step.pushedNormalCount = 0

    let moved = true
    for (let iter = 0; moved && iter < maxIterations; iter += 1) {
      ws.currWorldSeg.start.set(position.x, position.y + halfLen, position.z)
      ws.currWorldSeg.end.set(position.x, position.y - halfLen, position.z)
      clearContacts(step)
      for (const mesh of colliderMeshes) collectMeshContacts(step, mesh)
      weighShallowContacts(step)
      moved = resolveContacts(step)
    }
    if (moved) leaveConstriction(step)
  }
}
