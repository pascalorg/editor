import type { DoorNode, WindowNode } from '../schema'
import type { WindowType } from '../schema/nodes/opening-types'
import { getDoorOpeningSize } from './door-opening'

const OPENING_CUTOUT_BOTTOM_PADDING = 0.02

/**
 * The window types with a round form: one fixed pane, fixed slats, a sash on side hinges, and a sash on pins at
 * its middle (awning, tilt-turn). The others slide, stack or project, and stay rectangular.
 */
export const CIRCULAR_WINDOW_TYPES: ReadonlySet<WindowType> = new Set([
  'fixed',
  'casement',
  'awning',
  'tilt-turn',
  'louver',
])

/**
 * Whether an opening is built round: its wall cut, casing, frame and leaf all follow the ellipse
 * inscribed in width × height. A `circle` on a door that slides, folds or rolls, or beside fixed
 * lights, or on a window type outside `CIRCULAR_WINDOW_TYPES`, builds a rectangle throughout.
 */
export function isCircularOpening(opening: DoorNode | WindowNode): boolean {
  if (opening.openingShape !== 'circle' || opening.source) return false
  if (opening.type === 'window')
    return opening.openingKind === 'opening' || CIRCULAR_WINDOW_TYPES.has(opening.windowType)
  const size = getDoorOpeningSize(opening)
  if (size.width !== opening.width || size.height !== opening.height) return false
  return (
    opening.openingKind === 'opening' ||
    opening.doorType === 'hinged' ||
    opening.doorType === 'double' ||
    opening.doorType === 'french'
  )
}

/**
 * Whether the cutout profile's bottom edge is a flat chord. Cuts whose
 * bottom sits coplanar with the host wall base get extended slightly
 * downward to keep CSG away from coplanar faces — but only a flat chord
 * may extend; shifting a rounded bottom would distort the profile.
 */
export function hasFlatOpeningCutoutBottom(opening: DoorNode | WindowNode): boolean {
  if (isCircularOpening(opening)) return false
  if (opening.openingShape !== 'rounded' || opening.type !== 'window') return true

  if (opening.openingRadiusMode === 'individual') {
    const [, , bottomRight = 0, bottomLeft = 0] = opening.openingCornerRadii ?? [
      0.15, 0.15, 0.15, 0.15,
    ]
    return bottomRight <= 1e-6 && bottomLeft <= 1e-6
  }

  return Math.max(opening.cornerRadius ?? 0.15, 0) <= 1e-6
}

/**
 * Extends floor-level flat cutouts below the host wall so CSG never has to
 * subtract a face exactly coplanar with the wall base.
 */
export function getOpeningCutoutBottomPadding(
  opening: DoorNode | WindowNode,
  bottom: number,
): number {
  return bottom < 0.005 && hasFlatOpeningCutoutBottom(opening) ? OPENING_CUTOUT_BOTTOM_PADDING : 0
}
