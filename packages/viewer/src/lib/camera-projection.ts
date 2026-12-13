/**
 * Unjittered projection helpers for caches that key on a camera's frustum.
 *
 * TRAA shifts `camera.view` by a subpixel Halton offset (`[-0.5, +0.5]` px) on
 * every frame while keeping `width === fullWidth` and `height === fullHeight`.
 * Keying frustum/sort caches on the raw jittered matrix misses every frame;
 * keying on the exact unjittered matrix and expanding the frustum test by 1 px
 * per side covers all 32 jitter phases with zero missed edge geometry.
 */

export type CameraViewOffset = {
  enabled: boolean
  fullWidth: number
  fullHeight: number
  offsetX: number
  offsetY: number
  width: number
  height: number
}

export type ProjectionCameraLike = {
  isPerspectiveCamera?: boolean
  isOrthographicCamera?: boolean
  projectionMatrix: { elements: ArrayLike<number> }
  view?: CameraViewOffset | null
  fov?: number
  aspect?: number
  near?: number
  filmOffset?: number
  getFilmWidth?: () => number
  left?: number
  right?: number
  top?: number
  bottom?: number
  zoom?: number
}

const DEG2RAD = Math.PI / 180

/** True when `camera.view` is a pure full-frame subpixel jitter (e.g. TRAA). */
export function isSubpixelViewJitter(camera: ProjectionCameraLike): boolean {
  const view = camera.view
  if (!view?.enabled) return false
  if (camera.isPerspectiveCamera !== true && camera.isOrthographicCamera !== true) return false
  return (
    view.fullWidth > 2 &&
    view.fullHeight > 2 &&
    view.width === view.fullWidth &&
    view.height === view.fullHeight &&
    Math.abs(view.offsetX) <= 1 &&
    Math.abs(view.offsetY) <= 1
  )
}

/**
 * Writes the camera's projection matrix into `out` at `offset`, stripping any
 * full-frame subpixel view jitter without floating-point subtraction drift.
 * Returns whether subpixel view jitter was stripped.
 */
export function writeUnjitteredProjection(
  camera: ProjectionCameraLike,
  out: Float64Array,
  offset = 0,
): boolean {
  const e = camera.projectionMatrix.elements
  for (let i = 0; i < 16; i++) out[offset + i] = e[i]!
  if (!isSubpixelViewJitter(camera)) return false
  const zoom = camera.zoom ?? 1
  if (camera.isPerspectiveCamera === true) {
    // Recompute x/y scale directly from camera parameters: Three's makePerspective
    // computes `(left + width) - left`, which drifts by 1 ULP across jitter offsets.
    const fov = camera.fov ?? 50
    const aspect = camera.aspect ?? 1
    const fy = zoom / Math.tan(DEG2RAD * 0.5 * fov)
    const fx = fy / aspect
    const skew = camera.filmOffset ?? 0
    const filmWidth = skew !== 0 && camera.getFilmWidth ? camera.getFilmWidth() : 0
    out[offset + 0] = fx
    out[offset + 5] = fy
    out[offset + 8] = skew !== 0 && filmWidth !== 0 ? (fx * skew) / filmWidth : 0
    out[offset + 9] = 0
  } else {
    const left = camera.left ?? -1
    const right = camera.right ?? 1
    const top = camera.top ?? 1
    const bottom = camera.bottom ?? -1
    const dx = right - left
    const dy = top - bottom
    out[offset + 0] = dx !== 0 ? (2 * zoom) / dx : e[0]!
    out[offset + 5] = dy !== 0 ? (2 * zoom) / dy : e[5]!
    out[offset + 12] = dx !== 0 ? (-(right + left) * zoom) / dx : 0
    out[offset + 13] = dy !== 0 ? (-(top + bottom) * zoom) / dy : 0
  }
  return true
}

/**
 * Runs `fn` with `camera.projectionMatrix` temporarily unjittered and widened
 * by 1 pixel on each side when subpixel view jitter is active, so frustum tests
 * strictly contain the union of all subpixel jitter phases. Depth rows (`z`) are
 * untouched and the original matrix is restored before returning.
 */
export function withJitterSafeFrustum<T>(camera: ProjectionCameraLike, fn: () => T): T {
  if (!isSubpixelViewJitter(camera)) return fn()
  const view = camera.view!
  if (view.fullWidth <= 2 || view.fullHeight <= 2) return fn()
  const e = camera.projectionMatrix.elements as unknown as number[]
  const s0 = e[0]!
  const s5 = e[5]!
  const scaleX = (view.fullWidth - 2) / view.fullWidth
  const scaleY = (view.fullHeight - 2) / view.fullHeight
  if (camera.isPerspectiveCamera === true) {
    const s8 = e[8]!
    const s9 = e[9]!
    const skew = camera.filmOffset ?? 0
    const filmWidth = skew !== 0 && camera.getFilmWidth ? camera.getFilmWidth() : 0
    e[0] = s0 * scaleX
    e[5] = s5 * scaleY
    e[8] = skew !== 0 && filmWidth !== 0 ? (s0 * scaleX * skew) / filmWidth : 0
    e[9] = 0
    try {
      return fn()
    } finally {
      e[0] = s0
      e[5] = s5
      e[8] = s8
      e[9] = s9
    }
  }
  const s12 = e[12]!
  const s13 = e[13]!
  const left = camera.left ?? -1
  const right = camera.right ?? 1
  const top = camera.top ?? 1
  const bottom = camera.bottom ?? -1
  const zoom = camera.zoom ?? 1
  const dx = right - left
  const dy = top - bottom
  e[0] = s0 * scaleX
  e[5] = s5 * scaleY
  e[12] = dx !== 0 ? (-(right + left) * zoom * scaleX) / dx : 0
  e[13] = dy !== 0 ? (-(top + bottom) * zoom * scaleY) / dy : 0
  try {
    return fn()
  } finally {
    e[0] = s0
    e[5] = s5
    e[12] = s12
    e[13] = s13
  }
}
