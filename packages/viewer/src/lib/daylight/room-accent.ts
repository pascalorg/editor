import { daylightRooms, type RoomLamp } from './rooms'
import { daylightUniforms } from './runtime'

/**
 * How strong a shadow spot `lamp` gets. Beside a wall the cone would draw a hard arc on it, so
 * Ultra gives a wall lamp none: `lampGraze` lights that wall from close by.
 */
export const accentIntensity = (lamp: RoomLamp) =>
  Math.min(lamp.intensity, lamp.candela ?? Infinity) *
  (1 - daylightRooms.wallShare(lamp) * daylightUniforms.ultraCloseLight.value)
