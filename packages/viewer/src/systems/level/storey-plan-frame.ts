import type { AnyNode } from '@pascal-app/core'
import * as THREE from 'three'
import { planStoreyInteriors } from './interior-cull/storey-envelopes'

export type StoreyPlan = ReadonlyMap<string, number>
export type StoreyPlanner = (
  eye: THREE.Vector3,
  nodes: Readonly<Record<string, AnyNode>>,
  walkthrough: boolean,
) => StoreyPlan

type LevelFrame = { world: THREE.Matrix4; inverse: THREE.Matrix4 }
const levelFrames = new WeakMap<THREE.Object3D, LevelFrame>()

/**
 * World to level space, or null for a collapsed level. Levels are moved directly, without a
 * revision, so the world matrix itself is the key.
 */
export function levelInverse(root: THREE.Object3D): THREE.Matrix4 | null {
  let frame = levelFrames.get(root)
  if (!frame) {
    frame = { world: new THREE.Matrix4(), inverse: new THREE.Matrix4() }
    levelFrames.set(root, frame)
  }
  if (!frame.world.equals(root.matrixWorld)) {
    frame.world.copy(root.matrixWorld)
    frame.inverse.copy(root.matrixWorld).invert()
  }
  return root.matrixWorld.determinant() ? frame.inverse : null
}

type Shared = {
  time: number
  eye: THREE.Vector3
  nodes: unknown
  walkthrough: boolean
  plan: StoreyPlan
  readers: Set<object>
}
let shared: Shared | undefined

/**
 * One plan per frame for the systems that gate storeys. A reader coming back for a second plan
 * is in another frame, even when the clock stands still.
 */
export function storeyPlannerFor(reader: object, time: number): StoreyPlanner {
  return (eye, nodes, walkthrough) => {
    if (
      shared &&
      shared.time === time &&
      shared.nodes === nodes &&
      shared.walkthrough === walkthrough &&
      shared.eye.equals(eye) &&
      !shared.readers.has(reader)
    ) {
      shared.readers.add(reader)
      return shared.plan
    }
    const plan = planStoreyInteriors(eye, nodes, walkthrough)
    shared = { time, eye: eye.clone(), nodes, walkthrough, plan, readers: new Set([reader]) }
    return plan
  }
}
