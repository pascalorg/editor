/** Bounds on each axis's scale magnitude, shared by the Scale and Dimensions controls. */
export const MIN_ITEM_SCALE = 0.01
export const MAX_ITEM_SCALE = 10

export type DimensionAxis = 0 | 1 | 2
export type Vec3Tuple = [number, number, number]

const SCALE_TOLERANCE = 1e-9

/** Equal within a relative tolerance, so a typed value that round-trips through a division is a no-op. */
export function sameScale(a: readonly number[], b: readonly number[]): boolean {
  return [0, 1, 2].every((axis) => {
    const x = a[axis]!
    const y = b[axis]!
    return Math.abs(x - y) <= SCALE_TOLERANCE * Math.max(1, Math.abs(x), Math.abs(y))
  })
}

function clampMagnitude(value: number): number {
  return Math.min(MAX_ITEM_SCALE, Math.max(MIN_ITEM_SCALE, value))
}

export function isValidAssetDimension(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
}

/**
 * Returns the subset of axes (`0 = width`, `1 = height`, `2 = depth`) that have
 * a positive, finite base dimension on `asset.dimensions`.
 */
export function editableDimensionAxes(
  dimensions: readonly number[] | undefined | null,
): DimensionAxis[] {
  if (!Array.isArray(dimensions) || dimensions.length < 3) return []
  const axes: DimensionAxis[] = []
  for (const axis of [0, 1, 2] as const) {
    if (isValidAssetDimension(dimensions[axis])) axes.push(axis)
  }
  return axes
}

/**
 * Computes the next `ItemNode.scale` when editing physical dimension `axis` to
 * `requestedDimension` (in meters).
 *
 * - Returns `null` if `assetDimensions[axis]` is missing, zero, negative, or
 *   non-finite, or if `requestedDimension` is not a positive finite number.
 * - When `uniform` is `false`, updates only `axis` to `requested / baseDim`.
 * - When `uniform` is `true`, scales all three axes by the same factor so the
 *   item keeps its aspect ratio (for uniformly scaled items this sets all three
 *   axes to `requested / baseDim`). The factor is limited so no axis leaves
 *   `[MIN_ITEM_SCALE, MAX_ITEM_SCALE]`; the edited axis then stops short of
 *   the request rather than the proportions changing.
 * - Preserves each axis sign (for mirrored items) and keeps every magnitude
 *   within `[MIN_ITEM_SCALE, MAX_ITEM_SCALE]`.
 */
export function computeScaleForDimension(
  assetDimensions: readonly number[] | undefined | null,
  currentScale: readonly [number, number, number],
  axis: DimensionAxis,
  requestedDimension: number,
  uniform: boolean,
): Vec3Tuple | null {
  if (!Array.isArray(assetDimensions) || assetDimensions.length < 3) return null
  const baseDim = assetDimensions[axis]
  if (!isValidAssetDimension(baseDim)) return null
  if (!Number.isFinite(requestedDimension) || requestedDimension <= 0) return null

  const requestedMagnitude = requestedDimension / baseDim
  if (!Number.isFinite(requestedMagnitude)) return null
  const sign = (value: number) => (value < 0 ? -1 : 1)

  if (!uniform) {
    const next: Vec3Tuple = [currentScale[0], currentScale[1], currentScale[2]]
    next[axis] = sign(currentScale[axis]) * clampMagnitude(requestedMagnitude)
    return next
  }

  const magnitudes = currentScale.map(Math.abs) as Vec3Tuple
  if (magnitudes.some((magnitude) => !Number.isFinite(magnitude) || magnitude <= 0)) {
    const magnitude = clampMagnitude(requestedMagnitude)
    return currentScale.map((value) => sign(value) * magnitude) as Vec3Tuple
  }

  // One factor for every axis, limited by whichever axis reaches a bound first.
  const lowest = Math.max(...magnitudes.map((magnitude) => MIN_ITEM_SCALE / magnitude))
  const highest = Math.min(...magnitudes.map((magnitude) => MAX_ITEM_SCALE / magnitude))
  const factor = Math.min(highest, Math.max(lowest, requestedMagnitude / magnitudes[axis]))
  return currentScale.map((value, index) => sign(value) * magnitudes[index]! * factor) as Vec3Tuple
}
