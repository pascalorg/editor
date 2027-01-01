import { emitter, type Revision, useScene } from '@pascal-app/core'
import { useFrame } from '@react-three/fiber'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import { isLiveFrameHeld } from '../../../lib/live-frame-hold'
import { hasCommittedSceneRoot, pendingBuildsAfterEdit, pendingSceneBuildCount } from '../index'
import {
  buildFirstPersonColliderWorldFromRegistry,
  type FirstPersonColliderWorld,
} from './build-collider-world'
import { ColliderEdits, watchColliderEdits } from './collider-edits'
import { watchScriptedDoors } from './mechanism-targets'
import type { walkClearance } from './walk-clearance'

const PENDING_BUILD_STALL_MS = 1000
const PENDING_BUILD_MAX_WAIT_MS = 3000
const noop = () => {}
export type ColliderWorldOptions = {
  clearance?: ReturnType<typeof walkClearance>
  waitingRef?: RefObject<boolean>
  deferredRef?: RefObject<boolean>
}

/**
 * What a walk collides with, kept up to date with the scene. Drone has no gravity, no floor and no
 * collision, so it is not `active`: the world is dropped, and built again on the way back.
 * `onRebuild` follows each build of the whole world.
 */
export function useColliderWorld(
  worldRef: RefObject<FirstPersonColliderWorld | null>,
  active: boolean,
  onRebuild: () => void,
  onTimeout: () => void = noop,
  options?: ColliderWorldOptions,
) {
  const clearance = options?.clearance
  const waitingOutRef = options?.waitingRef
  const deferredOutRef = options?.deferredRef
  const [world, setWorld] = useState<FirstPersonColliderWorld | null>(null)
  const deferredRef = useRef(false)
  // Track the last settled document revision independently of worldRef.current so
  // even an initially empty (null) world waits for watchColliderEdits to settle.
  const settledRevisionRef = useRef<Revision | null>(null)
  // Scene builds since the world was last read: whether any were pending then, whether only the
  // openings were read, the pending count and whether the scene root had mounted, whether either
  // has changed since, and when first and last.
  const pendingBuildsRef = useRef({
    waiting: false,
    openingsOnly: false,
    last: 0,
    rooted: false,
    moved: false,
    movedAt: 0,
    changedAt: 0,
  })
  const editsRef = useRef<ColliderEdits | null>(null)

  const isCurrent = useCallback(
    () => settledRevisionRef.current === useScene.document.revision(),
    [],
  )

  const setDeferred = useCallback(
    (value: boolean) => {
      deferredRef.current = value
      if (deferredOutRef) deferredOutRef.current = value
    },
    [deferredOutRef],
  )

  const waitForBuilds = useCallback(
    (openingsOnly: boolean) => {
      const pending = pendingSceneBuildCount()
      const now = performance.now()
      const waiting = pending > 0
      pendingBuildsRef.current = {
        waiting,
        openingsOnly,
        last: pending,
        rooted: hasCommittedSceneRoot(),
        moved: false,
        movedAt: now,
        changedAt: now,
      }
      if (waitingOutRef) waitingOutRef.current = waiting
    },
    [waitingOutRef],
  )

  const rebuild = useCallback(() => {
    if (isLiveFrameHeld()) {
      setDeferred(true)
      return
    }
    setDeferred(false)
    waitForBuilds(false)
    settledRevisionRef.current = useScene.document.revision()
    const previous = worldRef.current
    const next = buildFirstPersonColliderWorldFromRegistry()
    // Publish the BVH and its revision together before disposing the previous world.
    worldRef.current = next
    onRebuild()
    clearance?.clear()
    setWorld(next)
    previous?.dispose()
  }, [clearance, onRebuild, setDeferred, waitForBuilds, worldRef])

  // An opening that lands has its node built again. Merging the whole house for it held two frames
  // of the walk, one at the landing and one when that build was done.
  const refreshOpenings = useCallback(() => {
    if (!worldRef.current) {
      if (isCurrent()) rebuild()
      return
    }
    worldRef.current.refreshOpenings()
    if (!isCurrent()) return
    const { waiting, openingsOnly } = pendingBuildsRef.current
    if (!waiting || openingsOnly) waitForBuilds(true)
  }, [isCurrent, rebuild, waitForBuilds, worldRef])

  useEffect(() => {
    if (!active) return
    editsRef.current = new ColliderEdits(useScene.getState().nodes)
    rebuild()
    const stop = watchColliderEdits(pendingBuildsAfterEdit, rebuild, onTimeout, clearance?.edit)
    return () => {
      stop()
      setDeferred(false)
      if (waitingOutRef) waitingOutRef.current = false
      settledRevisionRef.current = null
      worldRef.current?.dispose()
      worldRef.current = null
      setWorld(null)
    }
  }, [active, clearance, onTimeout, rebuild, setDeferred, waitingOutRef, worldRef])

  useEffect(() => {
    if (!active) return
    // Settling a leaf must not publish an unrelated, still-building edit.
    const settledOpening = () => {
      if (isCurrent()) refreshOpenings()
      else clearance?.invalidate()
    }
    const settledMechanism = () => {
      if (isCurrent()) rebuild()
      else clearance?.invalidate()
    }
    emitter.on('door:animation-completed', settledOpening)
    emitter.on('window:animation-completed', settledOpening)
    // A door built from a script opens by its model's clip, which reports no animation end.
    const stopWatching = watchScriptedDoors(settledOpening)
    // Any kind whose mechanism moves solid parts through its own geometry (a fence gate's leaves).
    emitter.on('mechanism:settled', settledMechanism)
    return () => {
      emitter.off('door:animation-completed', settledOpening)
      emitter.off('window:animation-completed', settledOpening)
      emitter.off('mechanism:settled', settledMechanism)
      stopWatching()
    }
  }, [active, clearance, isCurrent, rebuild, refreshOpenings])

  // A world built while walls, roofs, stairs or item models were still on their mount-time
  // placeholders (a walk started right after the viewer mounted) lets the player through them.
  // Rebuild as those builds settle: none left, or a count that moved since the last build and then
  // stopped (a node no system settles). Moved, not lower: other nodes can become pending while
  // walls finish. The count reads 1 before the scene root mounts, so the root mounting counts as a
  // move. While the count keeps moving (models loading one after another), rebuild a few seconds
  // after it started to, so what has built already blocks the player.
  useFrame(() => {
    if (!active || isLiveFrameHeld()) return
    if (deferredRef.current && isCurrent()) {
      rebuild()
      return
    }
    if (editsRef.current?.lookOpenings(useScene.getState().nodes)) refreshOpenings()
    const builds = pendingBuildsRef.current
    if (!builds.waiting || !isCurrent()) return
    const pending = pendingSceneBuildCount()
    const rooted = hasCommittedSceneRoot()
    const now = performance.now()
    if (pending !== builds.last || rooted !== builds.rooted) {
      if (!builds.moved) builds.movedAt = now
      builds.last = pending
      builds.rooted = rooted
      builds.moved = true
      builds.changedAt = now
    }
    const stalled = builds.moved && now - builds.changedAt >= PENDING_BUILD_STALL_MS
    const overdue = builds.moved && now - builds.movedAt >= PENDING_BUILD_MAX_WAIT_MS
    if (pending !== 0 && !stalled && !overdue) return
    if (builds.openingsOnly) refreshOpenings()
    else rebuild()
  })

  return world
}
