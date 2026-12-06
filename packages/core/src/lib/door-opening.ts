import {
  type DoorNode,
  doorMounting,
  doorMountingOverlap,
  doorOperator,
  doorOperatorHeight,
  isOutboardSlidingStyle,
} from '../schema/nodes/door'
import { openingHostFacing } from './opening-casing'

type DoorOpeningInput = {
  width: number
  height: number
  doorType?: string
  openingKind?: string
  source?: unknown
  sidelightLeft?: number
  sidelightRight?: number
  transomHeight?: number
  slidingStyle?: DoorNode['slidingStyle']
  operator?: DoorNode['operator']
  operatorHeight?: number
  mounting?: DoorNode['mounting']
}

/**
 * The wall cutout a door fills, and its leaf centre relative to the cutout centre, in the door's
 * own frame (metres). Bottom to top the cutout stacks the leaves (`height`), the head an exposed
 * operator box takes in the reveal (`headHeight`, 0 for every other door) and the transom.
 */
export function getDoorOpeningSize(door: DoorOpeningInput): {
  width: number
  height: number
  leafOffsetX: number
  headHeight: number
} {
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
  const headHeight =
    !door.source && doorOperator(door) === 'exposed' && doorMounting(door) === 'reveal'
      ? doorOperatorHeight(door)
      : 0
  return {
    width: door.width + left + right,
    height: door.height + headHeight + (lights ? (door.transomHeight ?? 0) : 0),
    leafOffsetX: (left - right) / 2,
    headHeight,
  }
}

/**
 * How high above its bottom a door reaches: its cutout, or the exposed operator box of a
 * face-mounted door where that is higher. That box sits on the wall face over the leaves, which
 * lap the head by `mountingOverlap`, so it is outside the cutout but needs the wall above it.
 */
export function getDoorHeadroom(
  door: DoorOpeningInput & Pick<Partial<DoorNode>, 'mountingOverlap'>,
): number {
  const { height } = getDoorOpeningSize(door)
  if (door.source || doorOperator(door) !== 'exposed' || doorMounting(door) !== 'face')
    return height
  return Math.max(height, door.height + doorMountingOverlap(door) + doorOperatorHeight(door))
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
