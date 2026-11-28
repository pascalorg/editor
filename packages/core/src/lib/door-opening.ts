import { type DoorNode, isOutboardSlidingStyle } from '../schema/nodes/door'
import { openingHostFacing } from './opening-casing'

/** Leaf centre relative to the full opening centre, in the door's own frame (metres). */
export function getDoorOpeningSize(door: {
  width: number
  height: number
  doorType?: string
  openingKind?: string
  source?: unknown
  sidelightLeft?: number
  sidelightRight?: number
  transomHeight?: number
  slidingStyle?: DoorNode['slidingStyle']
}): { width: number; height: number; leafOffsetX: number } {
  // Fixed lights frame a swing leaf, and the fixed side panels and transom an outboard sliding one.
  const lights =
    !door.source &&
    door.openingKind !== 'opening' &&
    (!door.doorType ||
      door.doorType === 'hinged' ||
      door.doorType === 'double' ||
      door.doorType === 'french' ||
      (door.doorType === 'sliding' && isOutboardSlidingStyle(door.slidingStyle)))
  const left = lights ? (door.sidelightLeft ?? 0) : 0
  const right = lights ? (door.sidelightRight ?? 0) : 0
  return {
    width: door.width + left + right,
    height: door.height + (lights ? (door.transomHeight ?? 0) : 0),
    leafOffsetX: (left - right) / 2,
  }
}

/** Keep the host cutout fixed when the leaf's facing changes. */
export function doorPositionForFacing(
  door: Pick<DoorNode, 'position' | 'rotation'> & Parameters<typeof getDoorOpeningSize>[0],
  nextRotation: DoorNode['rotation'],
): DoorNode['position'] {
  const { leafOffsetX } = getDoorOpeningSize(door)
  return [
    door.position[0] +
      leafOffsetX * (openingHostFacing({ rotation: nextRotation }) - openingHostFacing(door)),
    door.position[1],
    door.position[2],
  ]
}
