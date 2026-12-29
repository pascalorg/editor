import { daylightUniforms } from './runtime'

/** Lit lamp emitters × display white, as the room probes were calibrated. */
export const CALIBRATED_EMITTER = 4

/**
 * Room probes feed what they capture back into the scene as light, next to the analytic lamps and
 * windows. Brighter globes, wall glare and hall bounce are for the eye:
 * captured, they would light the room a second time. Returns the restore.
 */
export function calibrateCaptureLight() {
  const { emitterDisplay, ultraCloseLight, ultraHallBounce } = daylightUniforms
  const [display, close, hall] = [
    emitterDisplay.value,
    ultraCloseLight.value,
    ultraHallBounce.value,
  ]
  emitterDisplay.value = CALIBRATED_EMITTER
  ultraCloseLight.value = 0
  ultraHallBounce.value = 0
  return () => {
    emitterDisplay.value = display
    ultraCloseLight.value = close
    ultraHallBounce.value = hall
  }
}
