import type { Object3D } from 'three'
import { hideFromScene, showInScene, traverseSceneVisibility } from './scene-visibility'
import { withSuppressedShadowUpdate } from './shadow-cache'

// Level presentation and eye culling can independently own the same shadow-only mask.
// Suppress only the compiler's synchronous mask notification. Real geometry edits still publish.
const presentation = new WeakSet<Object3D>()
const interior = new WeakSet<Object3D>()

/** True when `InteriorCullSystem` currently holds `obj` off the color pass via `setInteriorHold`. */
export function isInteriorHeld(obj: Object3D): boolean {
  return interior.has(obj)
}

export function setInteriorHold(obj: Object3D, hidden: boolean) {
  const casts = obj.castShadow || obj.userData.compilerStandIn
  withSuppressedShadowUpdate(() => {
    if (hidden && casts) {
      interior.add(obj)
      showInScene(obj, 'distance-cull')
      hideFromScene(obj, 'shadow-only')
    } else {
      if (interior.delete(obj) && !presentation.has(obj)) showInScene(obj, 'shadow-only')
      if (hidden) hideFromScene(obj, 'distance-cull')
      else showInScene(obj, 'distance-cull')
    }
  })
}

/**
 * Shadow-caster-only hiding: removes an object (and its descendants) from the
 * color passes while keeping it in the shadow map, so a hidden roof or level
 * still shadows the interior and sun enters through windows correctly.
 *
 * Uses layer masks instead of `visible = false` for two reasons: `visible`
 * cascades (and, critically, prunes the object from the shadow pass too),
 * while layers are tested per-object against the rendering camera — the main
 * camera never enables the shadow-only layer, but every shadow-casting
 * light's shadow camera does (see `lights.tsx`).
 *
 * The mask itself belongs to `lib/scene-visibility.ts`, which reconciles this
 * with the isolation filter. Both calls are idempotent and cheap to reapply —
 * solo re-runs `applyShadowOnly` every frame so meshes rebuilt while hidden
 * get re-hidden.
 */
export function applyShadowOnly(root: Object3D): void {
  withSuppressedShadowUpdate(() =>
    traverseSceneVisibility(root, (obj) => {
      presentation.add(obj)
      hideFromScene(obj, 'shadow-only')
    }),
  )
}

export function clearShadowOnly(root: Object3D): void {
  withSuppressedShadowUpdate(() =>
    traverseSceneVisibility(root, (obj) => {
      presentation.delete(obj)
      if (!interior.has(obj)) showInScene(obj, 'shadow-only')
    }),
  )
}
