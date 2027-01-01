import {
  type AnyNodeId,
  type DocumentCommit,
  emitter,
  isNativeDoor,
  isNativeWindow,
  isScriptedNode,
  sceneRegistry,
  useInteractive,
  useScene,
} from '@pascal-app/core'
import { useFrame, useThree } from '@react-three/fiber'
import { type RefObject, useCallback, useEffect, useRef, useState } from 'react'
import type { Vector3 } from 'three'
import { isCaptureHoldActive, isLiveFrameHeld } from '../../../lib/live-frame-hold'
import { hasActiveCapturePresentation } from '../../../systems/level/capture-presentation-stack'
import type { BVHEcctrlApi } from '../bvh-ecctrl'
import type { useViewerEngine } from '../viewer-island'
import type { WalkWorld } from './build-collider-world'
import {
  colliderSourceRevision,
  subscribeFirstPersonColliderInvalidation,
  walkCellDependenciesReady,
} from './collider-invalidation'
import { affectsFirstPersonColliderWorld, hasDedicatedCollider } from './collider-nodes'
import { useEditGate } from './edit-gate'
import { watchScriptedDoors } from './mechanism-targets'
import type { MechanismColliders } from './use-mechanism-colliders'
import { walkClearance } from './walk-clearance'
import { acquireWalkColliderCells, advanceWalkCells, type WalkCells } from './walk-collider-cells'

type StreamedWorld = {
  /** Drone has no gravity, no floor and no collision: the world is dropped, and streamed again. */
  active: boolean
  engine: ReturnType<typeof useViewerEngine>
  body: RefObject<BVHEcctrlApi | null>
  /** Where the walker is, or will be. */
  focus: () => Vector3
  /** Whether nobody has said yet where the walk starts. */
  isUnplaced: () => boolean
  mechanisms: MechanismColliders
  /** An edit that no builder finishes. */
  onTimeout: () => void
}

/** What a walk stands on and runs into, streamed around the walker and kept up with the scene. */
export function useStreamedColliderWorld(options: StreamedWorld) {
  const { active, engine, body, focus, mechanisms, onTimeout } = options
  const latest = useRef(options)
  latest.current = options
  const invalidate = useThree((state) => state.invalidate)
  const [world, setWorld] = useState<WalkWorld | null>(null)
  const worldRef = useRef<WalkWorld | null>(null)
  const leaseRef = useRef<WalkCells | null>(null)
  const installedLease = useRef<WalkCells | null>(null)
  const lastNodes = useRef(useScene.getState().nodes)
  const dirty = useRef(false)
  const requiredSourceRev = useRef(0)
  const requiredRegistryRev = useRef(0)
  const editGate = useEditGate()
  const [clearance] = useState(walkClearance)

  const install = useCallback((next: WalkWorld | null) => {
    worldRef.current = next
    setWorld(next)
  }, [])

  const leaseSatisfiesRequiredSources = useCallback(
    (lease: WalkCells) =>
      lease.sourceRevision >= requiredSourceRev.current &&
      lease.registryRevision >= requiredRegistryRev.current,
    [],
  )

  /** The ground under the walker is of a scene that was edited since: no step, and nothing to use. */
  const isStale = useCallback(() => {
    if (isLiveFrameHeld() || hasActiveCapturePresentation() || !editGate.isCurrent()) return true
    const installed = installedLease.current
    if (!installed) return true
    // Require publication of a replacement ground that reflects both the current document revision
    // and any unrelated static collider invalidations that occurred while building.
    return (
      installed.revision !== useScene.document.revision() ||
      !leaseSatisfiesRequiredSources(installed)
    )
  }, [editGate, leaseSatisfiesRequiredSources])

  /** A capture may have the scene dressed up: defer initial and subsequent reads until restored. */
  const isHeld = useCallback(() => isCaptureHoldActive() || hasActiveCapturePresentation(), [])

  /** Whether an edit that is still being built leaves the ground around `position` as it was. */
  const isClear = useCallback(
    (position: Vector3, reach: number) => {
      const installed = installedLease.current
      return (
        !!installed &&
        !installed.behind &&
        !isLiveFrameHeld() &&
        !hasActiveCapturePresentation() &&
        !mechanisms.elevators.meshes().length &&
        clearance.permits(installed.revision, position, reach)
      )
    },
    [clearance, mechanisms],
  )

  const advanceWorld = useCallback(() => {
    const lease = leaseRef.current
    if (!lease || isHeld()) return
    const host = latest.current.engine
    if (host && !host.frameBudget) {
      invalidate()
      return
    }
    const { lease: source, world: next } = advanceWalkCells(
      lease,
      installedLease.current,
      focus(),
      latest.current.isUnplaced(),
      host?.frameBudget,
      !!host && !body.current?.group,
    )
    // No floor where there was one: it was taken away, and who stood on it starts anew.
    const emptied = !!installedLease.current && source !== installedLease.current && source.empty
    if ((next || emptied) && !walkCellDependenciesReady(source.stream.entryFocus)) {
      dirty.current = true
      if (source !== installedLease.current) {
        leaseRef.current = null
        source.discard()
      }
      invalidate()
      return
    }
    if (next || emptied || (!lease.stream.pending && !installedLease.current)) {
      if (installedLease.current !== source) {
        installedLease.current?.release()
        installedLease.current = source
        // In one go with the ground: a step can come before the next render.
        if (
          source.revision === useScene.document.revision() &&
          leaseSatisfiesRequiredSources(source)
        )
          clearance.clear()
      }
      if (next !== worldRef.current) {
        install(next)
        body.current?.wake()
      }
    }
    if (lease.stream.pending) invalidate()
  }, [body, clearance, focus, install, invalidate, isHeld, leaseSatisfiesRequiredSources])

  const refreshWorld = useCallback(() => {
    if (isHeld() || !editGate.isCurrent() || !walkCellDependenciesReady(focus())) {
      dirty.current = true
      invalidate()
      return
    }
    dirty.current = false
    const lease = acquireWalkColliderCells(
      latest.current.engine?.compiler.workers,
      !!worldRef.current,
    )
    if (leaseRef.current !== installedLease.current) leaseRef.current?.release()
    leaseRef.current = lease
    lastNodes.current = useScene.getState().nodes
  }, [editGate, focus, invalidate, isHeld])

  useEffect(() => {
    if (!active) return
    editGate.settle()
    refreshWorld()
    advanceWorld()
    mechanisms.moveTo(focus())

    const unsubscribeColliderInvalidation = subscribeFirstPersonColliderInvalidation(
      (nodeId, kind, poseOnly = false) => {
        const nodes = useScene.getState().nodes
        const node = nodeId ? nodes[nodeId as AnyNodeId] : undefined
        if (kind === 'node' && nodeId && poseOnly) {
          const interactive = useInteractive.getState()
          if (
            (isNativeWindow(node) && nodeId in interactive.windowAnimations) ||
            (isNativeDoor(node) && nodeId in interactive.doorAnimations)
          ) {
            return
          }
        }
        if (
          (kind === 'node' || kind === 'registry') &&
          node &&
          !affectsFirstPersonColliderWorld(node)
        ) {
          return
        }
        const dedicatedOnly =
          kind === 'node' && !!node && hasDedicatedCollider(node) && nodes === lastNodes.current
        if (!dedicatedOnly) {
          dirty.current = true
          // Unrelated static geometry changes (e.g. a newly built column) invalidate active edit
          // clearance and keep the gate closed until a lease capturing those revisions publishes.
          if (!nodeId || !clearance.covers(nodeId)) {
            clearance.invalidate()
            if (isStale()) {
              requiredSourceRev.current = Math.max(
                requiredSourceRev.current,
                colliderSourceRevision,
              )
              requiredRegistryRev.current = Math.max(
                requiredRegistryRev.current,
                sceneRegistry.revision,
              )
            }
          }
        }
        mechanisms.dirty = true
        mechanisms.openings.invalidate(nodeId, kind, node)
      },
    )

    const settleEdit = () => {
      editGate.settle()
      mechanisms.dirty = true
      refreshWorld()
      advanceWorld()
    }
    const onEdit = (commit: DocumentCommit) => {
      const installed = installedLease.current
      // Ground that something else had outdated by then says nothing about what was there.
      if (commit.base === installed?.revision && (dirty.current || leaseRef.current !== installed))
        clearance.invalidate()
      clearance.edit(commit)
    }
    const stopWatchingEdits = editGate.watch(settleEdit, onTimeout, hasDedicatedCollider, onEdit)
    // What comes to rest meanwhile is not where the ground before the edit has it.
    const onSettled = () => {
      if (isStale()) clearance.invalidate()
    }
    emitter.on('door:animation-completed', onSettled)
    emitter.on('window:animation-completed', onSettled)
    emitter.on('mechanism:settled', onSettled)

    return () => {
      stopWatchingEdits()
      emitter.off('door:animation-completed', onSettled)
      emitter.off('window:animation-completed', onSettled)
      emitter.off('mechanism:settled', onSettled)
      editGate.close()
      unsubscribeColliderInvalidation()
      dirty.current = false
      requiredSourceRev.current = 0
      requiredRegistryRev.current = 0
      if (installedLease.current !== leaseRef.current) installedLease.current?.release()
      installedLease.current = null
      leaseRef.current?.release()
      leaseRef.current = null
      mechanisms.clear()
      install(null)
    }
  }, [
    active,
    advanceWorld,
    clearance,
    editGate,
    focus,
    install,
    isStale,
    mechanisms,
    onTimeout,
    refreshWorld,
  ])

  useEffect(() => {
    if (!active || !engine?.residency) return
    return engine.residency.register({
      acquireSupport(bounds, epoch) {
        const stream = leaseRef.current?.stream
        if (!stream) throw new Error('Walk collision index is not available')
        invalidate()
        return stream.acquireSupport(bounds, epoch)
      },
    })
  }, [active, engine, invalidate])

  useEffect(() => {
    if (!active) return
    return watchScriptedDoors(() => {
      if (isStale()) clearance.invalidate()
      for (const id of sceneRegistry.byType.door!) {
        const node = useScene.getState().nodes[id as AnyNodeId]
        if (!isScriptedNode(node)) continue
        // One that is no native door has no leaf of its own among the colliders.
        if (isNativeDoor(node)) mechanisms.openings.syncDoor(node.id)
        else dirty.current = true
      }
    })
  }, [active, clearance, isStale, mechanisms])

  // A busy geometry pass can consume the whole work window before priority 3.6.
  // Give an already requested cell its turn early. New invalidations are still
  // reconciled after the geometry systems, under the same engine budget.
  useEffect(() => {
    if (!active) return
    return engine?.onFrame?.('pre', () => {
      if (!dirty.current && leaseRef.current?.stream.pending) advanceWorld()
    })
  }, [active, advanceWorld, engine])

  // After the walls and the geometry that the frame had to build.
  useFrame(() => {
    if (!active || isHeld()) return
    const position = focus()
    // Ground that was behind when it came is only good until there is some that is not.
    // And where there is none in it, nobody can tell whether there is none by now.
    const asked = leaseRef.current
    const behind = asked?.behind && (asked === installedLease.current || asked.stream.empty)
    if (dirty.current || (behind && walkCellDependenciesReady(position))) refreshWorld()
    const lease = leaseRef.current
    if (
      lease &&
      (lease !== installedLease.current ||
        lease.stream.pending ||
        lease.stream.needsUpdate(position))
    )
      advanceWorld()
  }, 3.6)

  const [ground] = useState(() => ({
    /** What is collided with now: the state is a render behind. */
    world: () => worldRef.current,
    /** The cells that were asked for last, for somewhere else than where the walker is. */
    stream: () => leaseRef.current?.stream,
    /** Whether something has changed that the cells do not know of yet. */
    isDirty: () => dirty.current,
    /** Whether what is installed is what was asked for last. */
    isInstalled: () => leaseRef.current === installedLease.current,
    install,
    isStale,
    isClear,
    /** Whether the walker may move: interactions wait for the whole scene, a step for what is near. */
    canStep: (reach: number) => {
      const group = body.current?.group
      return !isStale() || (!!group && isClear(group.position, reach))
    },
    /** Keeps a step out of what an edit is still changing. */
    constrain: ((...step) => {
      if (isStale()) clearance.constrain(...step)
    }) as typeof clearance.constrain,
  }))
  return { world, ground }
}
