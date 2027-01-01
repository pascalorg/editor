import { useFrame, useThree } from '@react-three/fiber'
import { useEffect, useRef } from 'react'
import { Vector3 } from 'three'
import useViewer from '../../../store/use-viewer'
import { characterStatus } from '../bvh-ecctrl'
import { resetWalkerStatus, walkerRuns, walkerStatus } from '../walker-status'
import type { WalkFloors } from './walk-floors'

/** Frames between two looks for the level that a drone flies on. */
const DRONE_LEVEL_EVERY = 10
const eye = new Vector3()

type Walker = {
  drone: boolean
  crouched: boolean
  floors: WalkFloors
  /** The walker stands in the scene. */
  present: () => boolean
  /** The host renders a still, or something of its own has the pointer. */
  frozen: () => boolean
  /** A cab carries the walker, who takes no step of their own. */
  carried: () => boolean
}

/**
 * Tells hosts what the walker does, for the sounds that they make. The level is written on foot by
 * whoever moves `floors` along, and looked up here for a drone, which pins none of what it passes.
 */
export function useWalkerStatus(walker: Walker) {
  const camera = useThree((state) => state.camera)
  const latest = useRef(walker)
  latest.current = walker
  const runs = useRef(false)
  const untilLevel = useRef(0)
  useFrame(() => {
    const { drone, crouched, floors, present, frozen, carried } = latest.current
    walkerStatus.listening = true
    if (drone && untilLevel.current-- <= 0) {
      untilLevel.current = DRONE_LEVEL_EVERY
      walkerStatus.levelId = floors.levelIdAt(camera.getWorldPosition(eye))
    }
    walkerStatus.active = !drone && present()
    walkerStatus.paused = frozen() || useViewer.getState().walkthroughSuspended
    // The body of before stands nowhere any more.
    walkerStatus.grounded = present() && characterStatus.isOnGround && !carried()
    runs.current = walkerRuns(runs.current, characterStatus.animationStatus)
    walkerStatus.running = runs.current && !crouched
  })
  useEffect(() => resetWalkerStatus, [])
}
