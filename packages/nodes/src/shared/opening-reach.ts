import { Box3, Vector3 } from 'three'

/** Metres that a frame, a handle or a casing stands out by. */
const FRAME = 0.3

/** All that an opening of a size can take up, whichever side its leaves are hung on and swing to. */
export function openingReach(width: number, height: number): Box3 {
  const max = new Vector3(width, height, Math.max(width, height)).addScalar(FRAME)
  return new Box3(max.clone().negate(), max)
}
