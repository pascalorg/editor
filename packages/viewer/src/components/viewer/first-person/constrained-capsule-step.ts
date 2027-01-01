import type { Mesh, Vector3 } from 'three'
import { stepCapsuleWithBvhCollisions } from './bvh-capsule-collision'

type CapsuleCollisionWorkspace = Parameters<typeof stepCapsuleWithBvhCollisions>[0]['workspace']

export type ConstrainStep = (
  position: Vector3,
  velocity: Vector3,
  radius: number,
  dt: number,
) => void

export type ConstrainedCapsuleStepOptions = {
  position: Vector3
  velocity: Vector3
  movingDir: Vector3
  velocityOnPlane: Vector3
  upAxis: Vector3
  stepStart: Vector3
  stepTaken: Vector3
  colliderMeshes: Mesh[]
  capsuleRadius: number
  capsuleLength: number
  delta: number
  maxIterations: number
  pushBackDamping: number
  pushBackThreshold: number
  workspace?: CapsuleCollisionWorkspace
  constrainStep?: ConstrainStep
}

/**
 * Advances the walking capsule through BVH collisions while enforcing an optional edit-region
 * step constraint. If a wall contact deflects horizontal motion into a constrained region, the
 * horizontal move is dropped and the step is re-solved vertically so airborne walkers keep
 * collision-safe gravity instead of hovering and accumulating phantom downward velocity.
 */
export function stepConstrainedCapsule(options: ConstrainedCapsuleStepOptions) {
  const {
    position,
    velocity,
    movingDir,
    velocityOnPlane,
    upAxis,
    stepStart,
    stepTaken,
    colliderMeshes,
    capsuleRadius,
    capsuleLength,
    delta,
    maxIterations,
    pushBackDamping,
    pushBackThreshold,
    workspace,
    constrainStep,
  } = options

  const startVy = velocity.y
  if (constrainStep) {
    stepStart.copy(position)
    constrainStep(position, velocity, capsuleRadius, delta)
    movingDir.copy(velocity).normalize()
    velocityOnPlane.copy(velocity).projectOnPlane(upAxis)
  }

  const stepArgs = {
    position,
    velocity,
    colliderMeshes,
    capsuleRadius,
    capsuleLength,
    delta,
    maxIterations,
    pushBackDamping,
    pushBackThreshold,
    workspace,
  }
  stepCapsuleWithBvhCollisions(stepArgs)

  if (!constrainStep || delta <= 0) return

  const rejected = () => {
    const taken = stepTaken.subVectors(position, stepStart)
    const { x, z } = taken.divideScalar(delta)
    constrainStep(stepStart, taken, capsuleRadius, delta)
    return taken.x !== x || taken.z !== z
  }

  if (!rejected()) return

  // Re-solve with horizontal movement removed so vertical motion remains collision-safe.
  position.copy(stepStart)
  velocity.set(0, startVy, 0)
  stepCapsuleWithBvhCollisions(stepArgs)

  if (rejected()) {
    // Even pure vertical settling slid horizontally into the constrained strip: hold safely
    // without accumulating phantom gravity across frames.
    position.copy(stepStart)
    velocity.set(0, 0, 0)
  } else {
    velocity.x = 0
    velocity.z = 0
  }
}
