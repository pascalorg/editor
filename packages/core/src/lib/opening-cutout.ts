import type { DoorNode, WindowNode } from '../schema'

const OPENING_CUTOUT_BOTTOM_PADDING = 0.02

/**
 * Whether the cutout profile's bottom edge is a flat chord. Cuts whose
 * bottom sits coplanar with the host wall base get extended slightly
 * downward to keep CSG away from coplanar faces — but only a flat chord
 * may extend; shifting a rounded bottom would distort the profile.
 */
export function hasFlatOpeningCutoutBottom(opening: DoorNode | WindowNode): boolean {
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
