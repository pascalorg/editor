import type { WallOpeningContribution } from '../registry/wall-opening'
import { type DoorNode, doorMounting, isOutboardSlidingStyle } from '../schema/nodes/door'
import { getDoorHeadroom } from './door-opening'
import { getDoorClearSpan, getDoorOperatorBox, slidingStyleLeafCounts } from './door-sliding'
import { openingHostFacing } from './opening-casing'

const outboard = (door: Partial<DoorNode>) =>
  door.doorType === 'sliding' && isOutboardSlidingStyle(door.slidingStyle)

/**
 * A door in its wall: a face-mounted operator box over the leaves needs the wall above the
 * cutout and takes a band on the face as long as its rail; an automatic sliding style draws
 * only its own leaf counts; such a door reports the passage it leaves open.
 */
export const doorWallOpening: WallOpeningContribution<DoorNode> = {
  headroom: getDoorHeadroom,
  // The box stands on one face, but the band counts through the whole wall: a new item does not
  // say which face it is for.
  faceBand: (door) => {
    if (doorMounting(door) !== 'face') return null
    const box = getDoorOperatorBox(door, { frame: 0, wall: 0 })
    if (box?.kind !== 'exposed') return null
    const facing = openingHostFacing(door)
    const bottom = door.position[1] - door.height / 2
    return {
      left: door.position[0] + Math.min(facing * box.left, facing * box.right),
      right: door.position[0] + Math.max(facing * box.left, facing * box.right),
      bottom: bottom + box.bottom,
      top: bottom + box.top,
    }
  },
  leafCounts: (door) =>
    outboard(door)
      ? {
          counts: slidingStyleLeafCounts(door.slidingStyle!),
          label: `${door.slidingStyle} sliding door`,
        }
      : undefined,
  clearPassage: (door) =>
    outboard(door) && door.openingKind !== 'opening' && !door.source
      ? getDoorClearSpan(door)
      : undefined,
}
