import {
  type AnyNode,
  type AnyNodeId,
  isItemAnimationActive,
  type LevelNode,
  sceneRegistry,
} from '@pascal-app/core'
import * as THREE from 'three'
import type { VisibilityRecord } from '../../../engine/visibility-plan'
import { CUTAWAY_LINKED_CULL_ENTER_M, CUTAWAY_LINKED_CULL_EXIT_M } from '../cutaway-cull-policy'
import type { InteriorStructure } from '../interior-structure-build'
import type { StoreyPlan } from '../storey-plan-frame'
import type { InteriorCullViewerState } from './cull-view'
import { depthTestedTarget } from './item-draws'
import { isPositionCoveredUnderCut } from './level-cover'
import { EDGE_GUARD } from './plate-coverage'
import { storeyInteriorVisible } from './storey-envelopes'

const slabInverse = new THREE.Matrix4()
const cutawayCenter = new THREE.Vector3()
const currentTarget = new THREE.Box3()

const withinMeasuredDraw = (object: THREE.Object3D, bounds: THREE.Box3) => {
  if (
    !(object instanceof THREE.Mesh) ||
    object instanceof THREE.SkinnedMesh ||
    object instanceof THREE.InstancedMesh ||
    object instanceof THREE.BatchedMesh ||
    object.geometry instanceof THREE.InstancedBufferGeometry ||
    object.morphTargetInfluences
  )
    return false
  const { geometry, material } = object
  const p = geometry.attributes.position
  if (
    !p ||
    ('data' in p ? p.data.version : p.version) ||
    !(Array.isArray(material) ? material.every(depthTestedTarget) : depthTestedTarget(material))
  )
    return false
  if (!geometry.boundingBox) geometry.computeBoundingBox()
  object.updateWorldMatrix(true, false)
  return (
    !!geometry.boundingBox &&
    bounds.containsBox(currentTarget.copy(geometry.boundingBox).applyMatrix4(object.matrixWorld))
  )
}

type DrawAnswer = {
  pass: number
  radius: number
  /** Path length the eye may reach before this answer can change. */
  until: number
  held: boolean
  candidate?: VisibilityRecord
}

type StoreyDrawView = {
  draws: InteriorStructure['draws']
  roomProofs: InteriorStructure['roomProofs']
  tiers: StoreyPlan
  lens: THREE.PerspectiveCamera
  cameraPos: THREE.Vector3
  nodes: Readonly<Record<string, AnyNode>>
  viewer: InteriorCullViewerState
  cutawayBelow: boolean
  protectedIds: ReadonlySet<string>
  heldObjects: ReadonlySet<THREE.Object3D>
  /** Ask every draw again, whatever the eye has travelled. */
  renew: boolean
  /** Filled in: the draws to hold, and those a room may still hide. */
  nextHeld: Set<THREE.Object3D>
  candidates: VisibilityRecord[]
  roomTargets: Map<number, THREE.Object3D[]>
}

/** Holds the indoor draws of a storey by its radius, and keeps an answer while the eye is near. */
export function createStoreyDrawGate() {
  const drawAnswers = new WeakMap<object, DrawAnswer>()
  const answerEye = new THREE.Vector3()
  const answerLens = new THREE.Matrix4()
  let answerPass = 0
  let answerIds = ''
  let travelled = 0

  return ({
    draws,
    roomProofs,
    tiers,
    lens,
    cameraPos,
    nodes,
    viewer,
    cutawayBelow,
    protectedIds,
    heldObjects,
    renew,
    nextHeld,
    candidates,
    roomTargets,
  }: StoreyDrawView) => {
    // Include the furthest near-plane corner, even with an asymmetric lens.
    const m = lens.projectionMatrix.elements
    const nearRadius =
      lens.near * Math.hypot(1, (1 + Math.abs(m[8])) / m[0], (1 + Math.abs(m[9])) / m[5]) +
      EDGE_GUARD
    travelled += answerEye.distanceTo(cameraPos)
    answerEye.copy(cameraPos)
    const guarded = [...protectedIds].join()
    if (renew || guarded !== answerIds || !answerLens.equals(lens.projectionMatrix)) answerPass++
    answerIds = guarded
    answerLens.copy(lens.projectionMatrix)
    for (const draw of draws.indoor.values()) {
      const { levelId, targets, ids, bounds } = draw
      const radius = tiers.get(levelId)
      if (radius === undefined || (protectedIds.size && ids.some((id) => protectedIds.has(id))))
        continue
      const known = drawAnswers.get(draw)
      if (known?.pass === answerPass && known.radius === radius && travelled < known.until) {
        if (known.held) for (const target of targets) nextHeld.add(target)
        else if (known.candidate) {
          candidates.push(known.candidate)
          roomTargets.set(known.candidate.handle, targets)
        }
        continue
      }
      if (cutawayBelow) {
        const levelNode = nodes[levelId as AnyNodeId] as LevelNode | undefined
        const levelObj = sceneRegistry.nodes.get(levelId)
        if (levelNode?.type !== 'level' || !levelObj || !levelObj.matrixWorld.determinant()) {
          continue
        }
        const allHeld = targets.length > 0 && targets.every((target) => heldObjects.has(target))
        if (
          bounds.distanceToPoint(cameraPos) <=
          (allHeld ? CUTAWAY_LINKED_CULL_EXIT_M : CUTAWAY_LINKED_CULL_ENTER_M)
        ) {
          continue
        }
        bounds
          .getCenter(cutawayCenter)
          .applyMatrix4(slabInverse.copy(levelObj.matrixWorld).invert())
        if (
          !Number.isFinite(cutawayCenter.x) ||
          !Number.isFinite(cutawayCenter.z) ||
          !isPositionCoveredUnderCut(levelId, [cutawayCenter.x, cutawayCenter.z], nodes, viewer)
        ) {
          continue
        }
        if (!storeyInteriorVisible(radius, bounds, cameraPos)) {
          for (const target of targets) nextHeld.add(target)
        }
        continue
      }
      // Distance to a box changes no faster than the eye moves, so an answer holds until the
      // eye has travelled the margin that decided it.
      const slack = Number.isFinite(radius) && radius >= 0
      const answer: DrawAnswer = {
        pass: answerPass,
        radius,
        until:
          travelled +
          (slack ? Math.abs(bounds.distanceToPoint(cameraPos) - radius) - 1e-4 : Infinity),
        held: !storeyInteriorVisible(radius, bounds, cameraPos),
      }
      drawAnswers.set(draw, answer)
      if (answer.held) {
        for (const target of targets) nextHeld.add(target)
        continue
      }
      const cells = roomProofs.get(levelId)
      if (!cells || ids.some((id) => isItemAnimationActive(id))) continue
      // Never claim a mixed page from an owner pivot or a prototype's box.
      // Include every possible owner and protect near-plane crossings.
      const { min, max } = bounds
      const owners = cells.filter(
        ({ box, holds }) =>
          box.containsBox(bounds) &&
          holds?.(bounds) !== false &&
          Math.min(
            min.x - box.min.x,
            min.y - box.min.y,
            min.z - box.min.z,
            box.max.x - max.x,
            box.max.y - max.y,
            box.max.z - max.z,
          ) > EDGE_GUARD,
      )
      let clear = true
      for (const { box } of owners) {
        const margin = box.distanceToPoint(cameraPos) - nearRadius
        answer.until = Math.min(answer.until, travelled + Math.abs(margin) - 1e-4)
        if (margin <= 0) clear = false
      }
      if (
        !owners.length ||
        !clear ||
        !targets.every((target) => withinMeasuredDraw(target, bounds))
      )
        continue
      const handle = -targets[0]!.id - 1
      answer.candidate = {
        handle,
        bounds: [min.x, min.y, min.z, max.x, max.y, max.z],
        cells: owners.map(({ id }) => id),
      }
      candidates.push(answer.candidate)
      roomTargets.set(handle, targets)
    }
  }
}
