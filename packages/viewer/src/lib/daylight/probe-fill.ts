import { Vector4 } from 'three'
import { daylightUniforms } from './runtime'

/** How far the fill of a room may move from the one it was captured in: about 3 % of its light. */
const STALE = 0.2
const change = new Vector4()

/**
 * The fill of `openDimRoom` in the reflections of a room. It follows the room the camera is in, so
 * a room captured from outside shows another. Always 0 below Ultra.
 */
export class ProbeFill {
  /** What the frame draws the rooms with. */
  readonly drawn = new Vector4(0, 0, 0, 0)
  /** It moved in this frame: two faces captured now would not agree. */
  easing = false
  private readonly captured = new Map<number, Vector4>()

  update() {
    const fill = daylightUniforms.ultraRoomFill.value
    this.easing = !this.drawn.equals(fill)
    this.drawn.copy(fill)
  }

  record(room: number) {
    this.captured.set(room, this.drawn.clone())
  }

  /** Whether a captured `room` is now drawn with another fill, once that has settled. */
  isStale(room: number) {
    const captured = this.captured.get(room)
    if (this.easing || !captured) return false
    return change.subVectors(this.drawn, captured).length() > STALE
  }
}
