import { isCaptureSessionOn, sceneRegistry } from '@pascal-app/core'
import type * as THREE from 'three'
import { syncCompiledFrames } from '../../../lib/compiled-frame-sync'
import { withSuppressedLayoutRevision } from '../../../lib/layer-pass'
import { withSuppressedShadowUpdate } from '../../../lib/shadow-cache'
import { hasLodCaptureView, lod0Locked } from '../../../lib/visual-lod'
import { beginCaptureBounds, touchesCapture } from '../capture-bounds-cache'
import { RoomCaptureGates } from '../room-capture-suspend'
import type { InteriorCullController } from './cull-view'

export type SuspendHook = {
  suspend: (bounds?: THREE.Box3) => boolean
  resume: () => boolean
}

const activeDistanceCulledIds = new Set<string>()
let distanceCullRevision = 0
export let presentationRevision = 0
export let distanceCullSuspendDepth = 0
let captureIds: ReadonlySet<string> | undefined
let distanceCullTransientToggleDepth = 0
const distanceCullListeners = new Set<(changedIds: ReadonlySet<string>) => void>()
export const activeSuspendHooks = new Set<SuspendHook>()
export const thumbnailCaptures = new Set<InteriorCullController>()

export function capturing() {
  return thumbnailCaptures.size > 0 || isCaptureSessionOn() || lod0Locked() || hasLodCaptureView()
}

export function interiorCullSuspended() {
  return distanceCullSuspendDepth > 0 || capturing()
}

// Key linked gates by physical level so stale copies can be collected.
export const linkedCullGates = new WeakMap<THREE.Object3D, (visible: boolean) => void>()

export function runTransientCullToggle(fn: () => void): void {
  withSuppressedLayoutRevision(() =>
    withSuppressedShadowUpdate(() => {
      distanceCullTransientToggleDepth++
      try {
        fn()
      } finally {
        distanceCullTransientToggleDepth--
      }
    }),
  )
}

/** True while `withDistanceCullSuspended` is applying its temporary suspend or resume toggle. */
export function isDistanceCullTransientToggle(): boolean {
  return distanceCullTransientToggleDepth > 0
}

/** Subscribe to synchronous deltas whenever the distance-culled node set changes (used by batching & export). */
export function subscribeDistanceCullChanges(
  listener: (changedIds: ReadonlySet<string>) => void,
): () => void {
  distanceCullListeners.add(listener)
  return () => {
    distanceCullListeners.delete(listener)
  }
}

/** Whether `nodeId` is currently held off the scene layer by distance culling. */
export function isDistanceCulledNode(nodeId: string): boolean {
  return (
    activeDistanceCulledIds.has(nodeId) &&
    (!distanceCullSuspendDepth || (!!captureIds && !captureIds.has(nodeId)))
  )
}

/** True when at least one node is currently held by distance culling. */
export function hasDistanceCulledNodes(): boolean {
  return (
    (!distanceCullSuspendDepth || !!captureIds) &&
    activeDistanceCulledIds.size > (captureIds?.size ?? 0)
  )
}

/** Batch subscribers see transient toggles too. Only presentation changes invalidate the eye plan. */
export function getDistanceCullRevision(): number {
  return distanceCullRevision
}

/** Replaces what one controller holds, and tells the subscribers what has changed. */
export function publishDistanceCulledIds(contributed: Set<string>, next: ReadonlySet<string>) {
  const changedIds = new Set<string>()
  for (const oldId of contributed) {
    if (!next.has(oldId)) changedIds.add(oldId)
  }
  for (const newId of next) {
    if (!contributed.has(newId)) changedIds.add(newId)
  }
  if (changedIds.size === 0) return false
  for (const oldId of contributed) activeDistanceCulledIds.delete(oldId)
  for (const newId of next) activeDistanceCulledIds.add(newId)
  contributed.clear()
  for (const newId of next) contributed.add(newId)
  presentationRevision++
  distanceCullRevision++
  if (distanceCullSuspendDepth === 0) {
    for (const listener of distanceCullListeners) listener(changedIds)
  }
  return true
}

export function collectLinkedGates(release = false) {
  const gates = new Set<(visible: boolean) => void>()
  for (const id of sceneRegistry.byType.level ?? []) {
    const level = sceneRegistry.nodes.get(id)
    if (!level) continue
    const gate = linkedCullGates.get(level)
    if (!gate) continue
    gates.add(gate)
    if (release) linkedCullGates.delete(level)
  }
  return gates
}

export function withDistanceCullSuspended<T>(fn: () => T): T {
  return suspendCull(fn)
}

// Linked capture instances are pass-local. Leave the shared gate closed.
export function withRoomCapture<T>(scene: THREE.Scene, bounds: THREE.Box3, fn: () => T): T {
  return suspendCull(() => {
    const gates = new RoomCaptureGates()
    try {
      runTransientCullToggle(() => gates.isolate(scene, bounds))
      return fn()
    } finally {
      if (gates.changed) runTransientCullToggle(() => gates.restore())
    }
  }, bounds)
}

function suspendCull<T>(fn: () => T, bounds?: THREE.Box3): T {
  if (bounds) beginCaptureBounds()
  if (distanceCullSuspendDepth > 0) return fn()
  const gates = bounds ? [] : collectLinkedGates()
  const affectedIds = new Set<string>()
  for (const id of activeDistanceCulledIds) {
    const object = sceneRegistry.nodes.get(id)
    if (!bounds || (object && touchesCapture(object, bounds))) affectedIds.add(id)
  }
  captureIds = bounds ? affectedIds : undefined
  distanceCullSuspendDepth++
  try {
    runTransientCullToggle(() => {
      for (const gate of gates) gate(true)
      let syncedObjects = false
      for (const hook of activeSuspendHooks) {
        if (hook.suspend(bounds)) syncedObjects = true
      }
      if (syncedObjects) syncCompiledFrames()
      if (!affectedIds.size) return
      distanceCullRevision += 1
      for (const listener of distanceCullListeners) listener(affectedIds)
    })
    return fn()
  } finally {
    distanceCullSuspendDepth--
    captureIds = undefined
    if (distanceCullSuspendDepth === 0) {
      runTransientCullToggle(() => {
        for (const gate of gates) gate(false)
        let resumedObjects = false
        for (const hook of activeSuspendHooks) {
          if (hook.resume()) resumedObjects = true
        }
        const restoreIds = bounds ? affectedIds : new Set(activeDistanceCulledIds)
        if (restoreIds.size > 0) {
          distanceCullRevision += 1
          for (const listener of distanceCullListeners) listener(restoreIds)
        }
        if (resumedObjects) syncCompiledFrames()
      })
    }
  }
}
