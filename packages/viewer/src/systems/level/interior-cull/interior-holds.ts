import { type AnyNode, sceneRegistry } from '@pascal-app/core'
import type * as THREE from 'three'
import { syncCompiledFrames } from '../../../lib/compiled-frame-sync'
import { getLayoutRevision } from '../../../lib/layer-pass'
import { SCENE_LAYER, SHADOW_ONLY_LAYER } from '../../../lib/layers'
import {
  expandHiddenHostIds,
  heldReasons,
  modelLayerMask,
  traverseSceneVisibility,
} from '../../../lib/scene-visibility'
import { setInteriorHold } from '../../../lib/shadow-only'
import { touchesCapture } from '../capture-bounds-cache'
import type { StructureEpoch } from '../interior-structure-build'
import { isStandInObject } from './item-draws'
import type { RingFades } from './ring-fades'
import {
  activeSuspendHooks,
  distanceCullSuspendDepth,
  publishDistanceCulledIds,
  type SuspendHook,
} from './suspension'

function sameMembers<T>(next: Set<T>, previous: Set<T>) {
  if (next.size !== previous.size) return false
  for (const value of next) if (!previous.has(value)) return false
  return true
}

// Only the floor proof can hide a caster slice in a local NodeBatch.
// Other holds retain the original caster policy and compiler ownership.
export function keepBatchedCasters(nextCulled: Set<string>, occluded: ReadonlySet<number>) {
  for (const id of nextCulled) {
    const root = sceneRegistry.nodes.get(id)
    if (root)
      traverseSceneVisibility(root, (target) => {
        const holds = heldReasons(target)
        if (
          holds?.has('batched') &&
          !occluded.has(root.id) &&
          (target.castShadow || isStandInObject(target))
        ) {
          nextCulled.delete(id)
        }
      })
  }
}

/** The holds one controller has written to the scene, and lifts while a capture reads it. */
export function createInteriorHolds(rings: RingFades) {
  const culledHostIds = new Set<string>()
  const heldObjects = new Set<THREE.Object3D>()
  const packedHolds = new Set<THREE.Object3D>()
  const contributedIds = new Set<string>()

  const released: THREE.Object3D[] = []
  const suspendHook: SuspendHook = {
    suspend: (bounds) => {
      // An in-band object can be fading even when no layer is held.
      rings.suspend()
      for (const obj of heldObjects) {
        if (bounds && !touchesCapture(obj, bounds)) continue
        released.push(obj)
        setInteriorHold(obj, false)
      }
      return released.length > 0
    },
    resume: () => {
      rings.resume()
      if (!released.length) return false
      for (const obj of released) setInteriorHold(obj, true)
      released.length = 0
      return true
    },
  }

  const listen = (nextHeld: ReadonlySet<THREE.Object3D>, nextCulled: ReadonlySet<string>) => {
    if (rings.size || nextCulled.size || nextHeld.size) activeSuspendHooks.add(suspendHook)
    else activeSuspendHooks.delete(suspendHook)
  }

  return {
    culledHostIds: culledHostIds as ReadonlySet<string>,
    heldObjects: heldObjects as ReadonlySet<THREE.Object3D>,
    /** What was asked to be held, before its hosted parts. */
    packedHolds: packedHolds as ReadonlySet<THREE.Object3D>,
    listen,
    match: (nextHeld: Set<THREE.Object3D>, nextCulled: Set<string>) =>
      sameMembers(nextHeld, packedHolds) && sameMembers(nextCulled, culledHostIds),
    replace(
      nextHeld: Set<THREE.Object3D>,
      nextCulled: Set<string>,
      nodes: Readonly<Record<string, AnyNode>>,
      epoch: StructureEpoch | undefined,
    ) {
      packedHolds.clear()
      for (const mesh of nextHeld) packedHolds.add(mesh)
      listen(nextHeld, nextCulled)
      if (!(nextHeld.size || nextCulled.size || culledHostIds.size || heldObjects.size))
        return false

      // Loss of proof always releases the complete host set on this frame.
      const expandedCulledIds = expandHiddenHostIds(nextCulled, nodes)
      for (const id of expandedCulledIds) {
        const obj = sceneRegistry.nodes.get(id)
        if (obj) traverseSceneVisibility(obj, (target) => nextHeld.add(target))
      }

      // A beauty hold may move a scene caster to the shadow-only layer. Never
      // promote an overlay or pick-only caster into a light's layer set.
      const depthLayers = (1 << SCENE_LAYER) | (1 << SHADOW_ONLY_LAYER)
      for (const obj of nextHeld) {
        if (obj.castShadow && !(modelLayerMask(obj) & depthLayers)) nextHeld.delete(obj)
      }
      let layersChanged = false
      for (const obj of heldObjects) {
        if (!nextHeld.has(obj)) {
          setInteriorHold(obj, false)
          heldObjects.delete(obj)
          layersChanged = true
        }
      }
      for (const obj of nextHeld) {
        if (
          !heldObjects.has(obj) ||
          !heldReasons(obj)?.has(
            obj.castShadow || isStandInObject(obj) ? 'shadow-only' : 'distance-cull',
          )
        ) {
          if (distanceCullSuspendDepth === 0) {
            setInteriorHold(obj, true)
          }
          heldObjects.add(obj)
          layersChanged = true
        }
      }

      culledHostIds.clear()
      for (const id of nextCulled) culledHostIds.add(id)
      // Account for our own layer writes, but leave subsequent listener edits
      // observable to the next frame.
      if (layersChanged && epoch) epoch.layout = getLayoutRevision()
      const moduleChanged = publishDistanceCulledIds(contributedIds, expandedCulledIds)

      if (layersChanged || moduleChanged) {
        syncCompiledFrames()
        return true
      }
      return false
    },
    releaseAll() {
      const hadAny = culledHostIds.size > 0 || heldObjects.size > 0 || contributedIds.size > 0
      for (const obj of heldObjects) {
        setInteriorHold(obj, false)
      }
      heldObjects.clear()
      packedHolds.clear()
      culledHostIds.clear()
      activeSuspendHooks.delete(suspendHook)
      const moduleChanged = publishDistanceCulledIds(contributedIds, culledHostIds)
      if (hadAny || moduleChanged) {
        syncCompiledFrames()
        return true
      }
      return false
    },
  }
}

export type InteriorHolds = ReturnType<typeof createInteriorHolds>
