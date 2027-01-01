import type { Camera } from 'three'

/** Consecutive unmoved draws after which deferred work may land. */
export const VIEW_SETTLE_FRAMES = 2
const POSE_EPSILON = 1e-5

type DrawnView = { world: number[]; projection: number[]; stationary: number }

const drawn = new WeakMap<Camera, DrawnView>()
let active: Camera | undefined

function unmoved(previous: readonly number[], next: readonly number[]) {
  for (let i = 0; i < 16; i++) if (Math.abs(previous[i]! - next[i]!) > POSE_EPSILON) return false
  return true
}

function sameView(view: DrawnView, camera: Camera) {
  return (
    unmoved(view.world, camera.matrixWorld.elements) &&
    unmoved(view.projection, camera.projectionMatrix.elements)
  )
}

/**
 * Record the view about to be drawn. Temporal antialiasing offsets the projection inside its own
 * pass and restores it, so the jitter never reaches this comparison.
 */
export function updateViewMotion(camera: Camera): void {
  camera.updateWorldMatrix(true, false)
  active = camera
  const view = drawn.get(camera)
  if (!view) {
    // A first view has nothing to defer against: its maps must draw.
    drawn.set(camera, {
      world: [...camera.matrixWorld.elements],
      projection: [...camera.projectionMatrix.elements],
      stationary: VIEW_SETTLE_FRAMES,
    })
    return
  }
  if (sameView(view, camera)) {
    view.stationary++
    return
  }
  // Below the epsilon the reference stays put, so a slow glide still adds up to a move.
  camera.matrixWorld.toArray(view.world)
  camera.projectionMatrix.toArray(view.projection)
  view.stationary = 0
}

/** Draws since the view last moved. A view nobody records counts as settled. */
export function getStationaryFrames(): number {
  return (active && drawn.get(active)?.stationary) ?? Number.POSITIVE_INFINITY
}

export function isCameraMoving(): boolean {
  return getStationaryFrames() < VIEW_SETTLE_FRAMES
}

/** Whether draws are being recorded: a settled answer is then evidence, not a default. */
export function isViewObserved(): boolean {
  return !!active
}

/**
 * The answer `isCameraMoving` will give at this frame's draw, for systems that run before it.
 * They must hold and release on the same frame as the shadow maps they aim.
 */
export function willDrawMoving(camera: Camera): boolean {
  const view = drawn.get(camera)
  if (!view) return false
  camera.updateWorldMatrix(true, false)
  return !sameView(view, camera) || view.stationary + 1 < VIEW_SETTLE_FRAMES
}

export function resetViewMotion(): void {
  if (active) drawn.delete(active)
  active = undefined
}
