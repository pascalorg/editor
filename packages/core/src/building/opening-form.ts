import { CIRCULAR_WINDOW_TYPES } from '../lib/opening-cutout'
import type { WindowType } from '../schema/nodes/opening-types'
import type { WallOpeningInput } from './wall-openings'

/** The size asked for. One side given makes a true circle; both make the ellipse they ask for. */
export function openingFormSize(
  { openingShape, width, height }: Pick<WallOpeningInput, 'openingShape' | 'width' | 'height'>,
  defaults: { width: number; height: number },
): { width: number; height: number } {
  if (openingShape !== 'circle')
    return { width: width ?? defaults.width, height: height ?? defaults.height }
  const across = width ?? height ?? defaults.height
  return { width: across, height: height ?? across }
}

/** The fields a window takes from what it is asked to be: slats, a hole with no glass, a circle. */
export function windowFormFields(windowType: WindowType, input: WallOpeningInput) {
  const { openingKind, openingShape, louverAngleDeg, louverPitch } = input
  return {
    ...(windowType === 'louver' ? { louverAngleDeg, louverPitch } : {}),
    ...(openingKind ? { openingKind } : {}),
    // A round window has no sill; a type with no round form builds a rectangle.
    ...(openingShape === 'circle'
      ? CIRCULAR_WINDOW_TYPES.has(windowType) || openingKind === 'opening'
        ? { openingShape: 'circle' as const, sill: false }
        : { openingShape: 'rectangle' as const }
      : {}),
  }
}
