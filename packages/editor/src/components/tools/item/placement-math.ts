import { isObject, TUNING } from '@pascal-app/core'
import { resolveSnapFlags } from '../../../lib/snapping-mode'
import useEditor, { getActiveSnappingMode } from '../../../store/use-editor'

// Sentinel returned when the active context's snapping mode disables grid snap.
// The snap helpers below treat any `step <= 0` as "no grid snap" and pass the
// raw value through. For items the default mode is now `lines` (grid off), so
// item placement/move is free + line-snap unless the user opts into `grid`.
function getGridSnapStep(): number {
  return resolveSnapFlags(getActiveSnappingMode()).grid ? useEditor.getState().gridSnapStep : 0
}

/**
 * R/T rotation: round the current angle to the nearest 45° then step ONE
 * increment in `direction` (+1 / -1), so the node always lands on a clean 45°
 * multiple regardless of its starting angle (12° → 45°, 40° → 90°) rather than a
 * blind ±45° from an arbitrary angle.
 */
export function steppedRotation(current: number, direction: 1 | -1): number {
  return (Math.round(current / TUNING.turn.key) + direction) * TUNING.turn.key
}

function positiveModulo(value: number, divisor: number): number {
  return ((value % divisor) + divisor) % divisor
}

/**
 * Snaps a position to the active grid step, aligning item edges to grid lines.
 */
export function snapToGrid(position: number, dimension: number, step = getGridSnapStep()): number {
  if (step <= 0) return position
  const halfDim = dimension / 2
  const offset = positiveModulo(halfDim, step)
  return Math.round((position - offset) / step) * step + offset
}

/**
 * Snap a value to the active grid step (used for wall-local positions).
 */
export function snapToHalf(value: number, step = getGridSnapStep()): number {
  if (step <= 0) return value
  return Math.round(value / step) * step
}

/**
 * Round a value up to the next multiple of `step`, with a minimum of `step`.
 */
export function snapUpToGridStep(value: number, step = getGridSnapStep()): number {
  if (step <= 0) return value
  return Math.max(step, Math.ceil(value / step) * step)
}

/**
 * Calculate item rotation in WALL-LOCAL space from normal.
 * Items are children of the wall mesh, so their rotation is relative to wall's local space.
 */
export function calculateItemRotation(normal: [number, number, number] | undefined): number {
  if (!normal) return 0

  return normal[2] > 0 ? 0 : Math.PI
}

/**
 * Determine which side of the wall based on the normal vector.
 * In wall-local space, the wall runs along X-axis, so the normal points along Z-axis.
 * Positive Z normal = 'front', Negative Z normal = 'back'
 */
export function getSideFromNormal(normal: [number, number, number] | undefined): 'front' | 'back' {
  if (!normal) return 'front'
  return normal[2] >= 0 ? 'front' : 'back'
}

/**
 * Check if the normal indicates a valid wall side face (front or back).
 * Filters out top face and thickness edges.
 *
 * In wall-local geometry space (after ExtrudeGeometry + rotateX):
 * - X axis: along wall direction
 * - Y axis: up (height)
 * - Z axis: perpendicular to wall (thickness direction)
 *
 * So valid side faces have normals pointing in ±Z direction (local space).
 */
export function isValidWallSideFace(normal: [number, number, number] | undefined): boolean {
  if (!normal) return false
  return Math.abs(normal[2]) > 0.7
}

/** Strip placement-only metadata flags before committing a draft. */
export function stripTransient(meta: any): any {
  if (!isObject(meta)) return meta
  const nextMeta = { ...(meta as Record<string, any>) }
  delete nextMeta.isNew
  delete nextMeta.isTransient
  return nextMeta
}
