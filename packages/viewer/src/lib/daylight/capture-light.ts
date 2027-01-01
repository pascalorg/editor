import { Vector4 } from 'three'
import { daylightUniforms } from './runtime'

/** Lit lamp emitters × display white, as the room probes were calibrated. */
export const CALIBRATED_EMITTER = 4

const NO_FILL = new Vector4(0, 0, 0, 0)

/**
 * Room probes feed what they capture back into the scene as light, next to the analytic lamps and
 * windows. Ultra's brighter globes, backlit panes, room fill and hall bounce are for the eye:
 * captured, they would light the room a second time. Returns the restore.
 */
export function calibrateCaptureLight() {
  const { emitterDisplay, ultraCloseLight, ultraRoomFill, ultraHallBounce } = daylightUniforms
  const [display, close, fill] = [emitterDisplay.value, ultraCloseLight.value, ultraRoomFill.value]
  const hall = ultraHallBounce.value
  emitterDisplay.value = CALIBRATED_EMITTER
  ultraCloseLight.value = 0
  ultraRoomFill.value = NO_FILL
  ultraHallBounce.value = 0
  return () => {
    emitterDisplay.value = display
    ultraCloseLight.value = close
    ultraRoomFill.value = fill
    ultraHallBounce.value = hall
  }
}
