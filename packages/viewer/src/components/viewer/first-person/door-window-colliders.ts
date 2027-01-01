import {
  type AnyNode,
  type AnyNodeId,
  type DoorNode,
  isNativeWindow,
  sceneRegistry,
  useInteractive,
} from '@pascal-app/core'
import type { Mesh, Object3D } from 'three'
import {
  buildWindowColliderMesh,
  type DoorColliders,
  isFirstPersonDoorColliderEligible,
  isFirstPersonWindowColliderEligible,
  syncDoorColliderMeshes,
} from './build-collider-world'
import type { ColliderInvalidationKind } from './collider-invalidation'
import {
  disposeColliderMeshes,
  hasDoorWorldMatrixChanged,
  hasWindowWorldMatrixChanged,
} from './collider-meshes'
import { drawnPartCount } from './compiled-parts'
import type { NearbyMechanisms } from './nearby-mechanisms'

/**
 * The leaves and sashes around the walker. `isRebuilding` tells of a node whose own build is under
 * way: its leaves are drawn at rest by the build that follows a motion. `publish` gets the meshes
 * when there are others, `wake` is called when one of them moved.
 */
export function createDoorWindowColliders(
  nearby: NearbyMechanisms,
  isRebuilding: (id: AnyNodeId) => boolean,
  publish: (meshes: Mesh[]) => void,
  wake: () => void,
) {
  const doors: DoorColliders = new Map()
  const windows = new Map<AnyNodeId, Mesh>()
  const dirtyWindows = new Set<AnyNodeId>()
  const emptyWindows = new Map<AnyNodeId, { root: Object3D | undefined; parts: number }>()
  /** At the end of their swing, with their own build to wait for. */
  const settledWindows = new Set<AnyNodeId>()

  const publishMeshes = () => publish([...Array.from(doors.values()).flat(), ...windows.values()])

  const windowsDrifted = () => {
    const { windowAnimations } = useInteractive.getState()
    for (const id of windows.keys())
      if (!nearby.ids.window.has(id)) {
        dirtyWindows.add(id)
        return true
      }
    let drifted = false
    for (const rawId of nearby.ids.window) {
      const id = rawId as AnyNodeId
      if (isRebuilding(id)) continue
      if (dirtyWindows.has(id)) return true
      const existing = windows.get(id)
      const root = sceneRegistry.nodes.get(id)
      const eligible = isFirstPersonWindowColliderEligible(id)
      if (existing) {
        if (
          !eligible ||
          existing.userData.windowRoot !== root ||
          hasWindowWorldMatrixChanged(existing, root)
        ) {
          dirtyWindows.add(id)
          emptyWindows.delete(id)
          drifted = true
        }
      } else if (eligible) {
        if (id in windowAnimations) continue
        const empty = emptyWindows.get(id)
        if (!empty || empty.root !== root || empty.parts !== drawnPartCount(root)) {
          dirtyWindows.add(id)
          emptyWindows.delete(id)
          drifted = true
        }
      } else {
        emptyWindows.delete(id)
      }
    }
    return drifted
  }

  const doorsDrifted = () => {
    for (const id of doors.keys()) if (!nearby.ids.door.has(id)) return true
    for (const rawId of nearby.ids.door) {
      const id = rawId as DoorNode['id']
      const existing = doors.get(id)
      const root = sceneRegistry.nodes.get(id)
      const eligible = isFirstPersonDoorColliderEligible(id)
      if (
        Boolean(existing) !== eligible ||
        (existing?.[0] &&
          (existing[0].userData.doorRoot !== root || hasDoorWorldMatrixChanged(existing[0], root)))
      )
        return true
    }
    return false
  }

  return {
    hasDrifted: () => windowsDrifted() || doorsDrifted(),

    syncDoor(id: DoorNode['id']) {
      if (!nearby.ids.door.has(id)) return
      if (syncDoorColliderMeshes(doors, id)) publishMeshes()
      wake()
    },

    settleWindow(id: AnyNodeId) {
      settledWindows.add(id)
    },

    /** Takes the windows that came to rest and have been built since. */
    takeSettledWindows() {
      if (!settledWindows.size) return
      const activeWindowAnimations = useInteractive.getState().windowAnimations
      let changed = false
      for (const id of settledWindows) {
        if (isRebuilding(id) || id in activeWindowAnimations) continue
        settledWindows.delete(id)
        if (!nearby.ids.window.has(id)) continue
        dirtyWindows.delete(id)
        const old = windows.get(id)
        const next = buildWindowColliderMesh(id)
        if (old) disposeColliderMeshes([old])
        if (next) windows.set(id, next)
        else windows.delete(id)
        changed = true
      }
      if (changed) {
        publishMeshes()
        wake()
      }
    },

    /** Marks the windows whose sashes have to be read again. */
    invalidate(
      nodeId: string | undefined,
      kind: ColliderInvalidationKind | undefined,
      node?: AnyNode,
    ) {
      if (isNativeWindow(node)) {
        dirtyWindows.add(node.id)
        emptyWindows.delete(node.id)
      } else if (kind === 'registry') {
        if (nodeId) {
          const id = nodeId as AnyNodeId
          if (windows.has(id) || emptyWindows.has(id)) {
            dirtyWindows.add(id)
            emptyWindows.delete(id)
          }
        } else {
          emptyWindows.clear()
          for (const id of windows.keys()) dirtyWindows.add(id)
        }
      }
    },

    /** Makes those that are missing or out of date, and drops the ones left behind. */
    reconcile() {
      let openingsChanged = false
      const activeDoorIds = nearby.ids.door
      for (const existingId of doors.keys()) {
        if (activeDoorIds.has(existingId)) continue
        const old = doors.get(existingId)
        if (old) disposeColliderMeshes(old)
        doors.delete(existingId)
        openingsChanged = true
      }
      for (const id of activeDoorIds) {
        if (syncDoorColliderMeshes(doors, id as DoorNode['id'])) {
          openingsChanged = true
        }
      }

      const activeWindowAnimations = useInteractive.getState().windowAnimations
      const activeWindowIds = nearby.ids.window
      for (const existingId of windows.keys()) {
        if (activeWindowIds.has(existingId)) continue
        const old = windows.get(existingId)
        if (old) disposeColliderMeshes([old])
        windows.delete(existingId)
        dirtyWindows.delete(existingId)
        emptyWindows.delete(existingId)
        openingsChanged = true
      }
      for (const rawId of activeWindowIds) {
        const id = rawId as AnyNodeId
        const hasDirtyCollider = dirtyWindows.has(id)
        if (isRebuilding(id) || (id in activeWindowAnimations && !hasDirtyCollider)) {
          continue
        }
        const existing = windows.get(id)
        const root = sceneRegistry.nodes.get(id)
        const eligible = isFirstPersonWindowColliderEligible(id)
        if (!existing && !eligible) {
          dirtyWindows.delete(id)
          emptyWindows.delete(id)
          continue
        }
        if (
          existing &&
          eligible &&
          existing.userData.windowRoot === root &&
          !hasDirtyCollider &&
          !hasWindowWorldMatrixChanged(existing, root)
        ) {
          continue
        }
        dirtyWindows.delete(id)
        const next = eligible ? buildWindowColliderMesh(id) : null
        if (eligible && !next) {
          emptyWindows.set(id, { root, parts: drawnPartCount(root) })
        } else {
          emptyWindows.delete(id)
        }
        if (existing) {
          disposeColliderMeshes([existing])
          openingsChanged = true
        }
        if (next) {
          windows.set(id, next)
          openingsChanged = true
        } else {
          windows.delete(id)
        }
      }
      if (openingsChanged) publishMeshes()
      return openingsChanged
    },

    clear() {
      dirtyWindows.clear()
      emptyWindows.clear()
      for (const leaves of doors.values()) disposeColliderMeshes(leaves)
      doors.clear()
      disposeColliderMeshes(windows.values())
      windows.clear()
      settledWindows.clear()
      publish([])
    },
  }
}
