import type { CaptureRoom } from './room-capture-bounds'

/** A house settles whole. Beyond this, only the rooms nearest the eye are worth their captures. */
const WHOLE_BUILDING_ROOMS = 24
/** As many rooms as the reflection atlas holds by default. */
const NEAREST_ROOMS = 8

/**
 * The rooms worth capturing from here: the first few of `order` that can be captured, finished ones
 * included, so the window moves with the eye and never slides on through a tower. Undefined when
 * the building is small enough to finish. Tiles outlive the window they were captured in.
 */
export function roomWindow(
  roomCount: number,
  order: readonly number[],
  capturable: (index: number) => boolean,
): ReadonlySet<number> | undefined {
  if (roomCount <= WHOLE_BUILDING_ROOMS) return undefined
  const window = new Set<number>()
  for (const index of order) {
    if (!capturable(index)) continue
    window.add(index)
    if (window.size === NEAREST_ROOMS) break
  }
  return window
}

/** Whether daylight reaches the room at all. A blind, open or flat one has no grid to capture. */
export function litRoom(room: CaptureRoom & { skyVisibility: number }) {
  const { min, max } = room.bounds
  return room.enclosed && room.skyVisibility > 0 && min.x < max.x && min.y < max.y && min.z < max.z
}
