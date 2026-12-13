import type { Light, LightShadow, Object3D } from 'three'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { pendingPerfWork } from './perf-pending-work'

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

/** A scene without receivers never consumes needsUpdate; don't report it as work forever. */
const MAX_MISSED_SHADOW_PASSES = 3

let updateRequested = false
const pending = pendingPerfWork('shadow-cache')

/** Redraw every cached shadow map once. Later caster changes request their own redraw. */
export function requestShadowUpdate(): void {
  updateRequested = true
  if (PERF_OVERLAY_ENABLED) pending.set(shadowsAvailable)
}

let shadowsAvailable = false
let framesWithoutPass = new WeakMap<ShadowLight, number>()
export function suspendShadowPendingWork(): void {
  shadowsAvailable = false
  pending.set(false)
}

export function clearShadowPendingWork(): void {
  shadowsAvailable = false
  framesWithoutPass = new WeakMap()
  updateRequested = false
  pending.set(false)
}

/** No receiver means Three never runs a shadow pass, even with needsUpdate set. */
export function advanceShadowFrame(lights: readonly ShadowLight[] = [], enabled = true): void {
  if (!PERF_OVERLAY_ENABLED) return
  shadowsAvailable = enabled && lights.some((light) => light.castShadow && light.intensity > 0)
  let waiting = false
  for (const light of lights) {
    if (!enabled || !light.castShadow || light.intensity <= 0 || !light.shadow) continue
    const missed = light.shadow.needsUpdate ? (framesWithoutPass.get(light) ?? 0) + 1 : 0
    framesWithoutPass.set(light, missed)
    waiting ||= missed < MAX_MISSED_SHADOW_PASSES && (updateRequested || light.shadow.needsUpdate)
  }
  pending.set(waiting)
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
  const all = sceneChanged || updateRequested
  updateRequested = false
  let drawing = false
  let waiting = false
  for (const light of lights) {
    const shadow = light.shadow
    if (!shadow || shadow.autoUpdate) continue
    if (lightChanged(light) || all) stale.add(light)
    if (stale.has(light) && light.intensity > 0) {
      stale.delete(light)
      shadow.needsUpdate = true
    }
    drawing ||= shadow.needsUpdate
    if (
      PERF_OVERLAY_ENABLED &&
      light.castShadow &&
      light.intensity > 0 &&
      shadow.needsUpdate &&
      (framesWithoutPass.get(light) ?? 0) < MAX_MISSED_SHADOW_PASSES
    )
      waiting = true
  }
  if (PERF_OVERLAY_ENABLED && waiting && shadowsAvailable) pending.set(true)
  return drawing
}
