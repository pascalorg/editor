import type { WallOpeningContribution } from '../registry/wall-opening'
import { type DoorNode, doorMounting, isOutboardSlidingStyle } from '../schema/nodes/door'
import {
  getDoorClearSpan,
  getDoorHeadroom,
  getDoorOperatorBox,
  getSlidingRail,
  slidingStyleLeafCounts,
} from './door-sliding'
import { openingHostFacing } from './opening-casing'

const outboard = (door: Partial<DoorNode>) =>
  door.doorType === 'sliding' && isOutboardSlidingStyle(door.slidingStyle)

/**
 * A door in its wall: an automatic sliding door on the wall face carries parts over its head (the
 * leaves lapping it, their rail, an exposed operator box), which need the wall above the cutout
 * and take a band on the face as long as the rail, whatever the operator; an automatic sliding
 * style draws only its own leaf counts; such a door reports the passage it leaves open.
 */
export const doorWallOpening: WallOpeningContribution<DoorNode> = {
  headroom: getDoorHeadroom,
  // The parts stand on one face, but the band counts through the whole wall: a new item does not
  // say which face it is for. Only heights and spans are read: the depth does not matter.
  faceBand: (door) => {
    if (door.source || doorMounting(door) !== 'face') return null
    const flat = { frame: 0, wall: 0 }
    const rail = getSlidingRail(door, flat)
    if (!rail) return null
    const box = getDoorOperatorBox(door, flat)
    const top = Math.max(rail.top, box?.kind === 'exposed' ? box.top : rail.top)
    const facing = openingHostFacing(door)
    const bottom = door.position[1] - door.height / 2
    return {
      left: door.position[0] + Math.min(facing * rail.left, facing * rail.right),
      right: door.position[0] + Math.max(facing * rail.left, facing * rail.right),
      bottom: bottom + rail.bottom,
      top: bottom + top,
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
