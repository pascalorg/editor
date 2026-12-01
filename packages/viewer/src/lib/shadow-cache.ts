import type { Light, LightShadow, Object3D } from 'three'

/**
 * Cached shadow maps. A shadow-casting light whose `shadow.autoUpdate` is off keeps its map until
 * something the map depends on changes, so moving only the eye (an orbit, a walkthrough) draws
 * no shadow pass. The frame's scene walk (scene-matrices.ts) reports caster changes it sees:
 * a caster that moved, swapped geometry, appeared or vanished, or a visibility flip. Changes the
 * walk cannot see (a document edit whose geometry lands a few frames later, materials, batches)
 * call {@link requestShadowUpdate}. Each light's own placement, target, frustum and map settings
 * are compared here.
 */

type ShadowLight = Light & {
  shadow?: LightShadow
  target?: Object3D
}

/** Frames a request keeps cached maps redrawing: rebuilds a commit triggers land a frame or two later. */
export const SHADOW_SETTLE_FRAMES = 3

let pendingFrames = 0

/** Redraw every cached shadow map for the next few frames drawn. Draws no frame by itself. */
export function requestShadowUpdate(): void {
  pendingFrames = SHADOW_SETTLE_FRAMES
}

/** For the render loop: one frame was drawn. */
export function advanceShadowFrame(): void {
  if (pendingFrames > 0) pendingFrames--
}

/** light matrix, target matrix, shadow projection (16 each), map size, bias, normal bias, radius, mask. */
const SIGNATURE = 16 * 3 + 6
const signatures = new WeakMap<ShadowLight, Float64Array>()
/** Lights owed a redraw while they shine at zero intensity: drawn once they light something. */
const stale = new WeakSet<ShadowLight>()

function write(
  signature: Float64Array,
  offset: number,
  values: ArrayLike<number>,
  changed: boolean,
) {
  for (let i = 0; i < values.length; i++) {
    const value = values[i]!
    if (signature[offset + i] !== value) {
      signature[offset + i] = value
      changed = true
    }
  }
  return changed
}

function lightChanged(light: ShadowLight): boolean {
  const shadow = light.shadow!
  let signature = signatures.get(light)
  let changed = false
  if (!signature) {
    signature = new Float64Array(SIGNATURE).fill(Number.NaN)
    signatures.set(light, signature)
    changed = true
  }
  changed = write(signature, 0, light.matrixWorld.elements, changed)
  if (light.target) changed = write(signature, 16, light.target.matrixWorld.elements, changed)
  changed = write(signature, 32, shadow.camera.projectionMatrix.elements, changed)
  return write(
    signature,
    48,
    [
      shadow.mapSize.x,
      shadow.mapSize.y,
      shadow.bias,
      shadow.normalBias,
      shadow.radius,
      shadow.camera.layers.mask,
    ],
    changed,
  )
}

/**
 * Flags the cached maps of this frame's lights that need a redraw: all of them when the walk saw
 * a caster change or a request is pending, else those whose own light changed. Returns whether
 * any map will draw this frame.
 */
export function markCachedShadows(lights: readonly ShadowLight[], sceneChanged: boolean): boolean {
  const all = sceneChanged || pendingFrames > 0
  let drawing = false
  for (const light of lights) {
    const shadow = light.shadow
    if (!shadow || shadow.autoUpdate) continue
    if (lightChanged(light) || all) stale.add(light)
    if (stale.has(light) && light.intensity > 0) {
      stale.delete(light)
      shadow.needsUpdate = true
    }
    drawing ||= shadow.needsUpdate
  }
  return drawing
}
