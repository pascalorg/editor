import { MathUtils, Vector4 } from 'three'
import { dot, negateOnBackSide, normalWorldGeometry, smoothstep, vec4 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { adaptAndSnapDaylightValue, DAYLIGHT_EV_SETTLE_EPS } from './adaptation'
import { indoorEV } from './photometry'
import type { RoomLighting } from './rooms'
import { daylightUniforms } from './runtime'

/** Stops added in a room its windows leave dim. */
const LIFT_EV = 0.6
/** Extra light between its surfaces: a probe holds one bounce, a white room many. */
const FILL = 2
/** More of it on faces turned away from the window, which the bright walls opposite light. */
const RETURN = 3.25
/** Heights in meters between which it builds up: the lower room stays shaded. */
const FILL_FROM = 0.8
const FILL_TO = 2.2
/**
 * A face that looks up, even a little, sees the bright ceiling from low down: the inside of a bath,
 * a basin, a table top. The floor stays as it is, and so do upright fronts and what leans over it.
 */
const LOW_FROM = 0.06
const LOW_TO = 0.3
/** Upward part of the normal from which it gets all of that light: a bath leans by 0.1 to 0.2. */
const LOW_TILT = 0.1

/** Stops an Ultra night leaves out of a room whose lamps were authored low. */
const MOOD_EV = -0.4
/** Mean authored level of the lit lamps, in cd: the full mood up to the first, none from the last. */
const MOOD_FULL = 2
const MOOD_NONE = 3.6

const target = new Vector4()

/**
 * How far an Ultra day opens up a room, 0 to 1. The meter adapts only partly, so white fittings
 * beside a single window read mid-grey. A room that is already bright gets nothing: its pale
 * furniture would wash out. Neither does lamplight, which the night balance tunes.
 */
export function dimRoomShare(
  { rooms, portalGain, bounceGain }: RoomLighting,
  room: number,
  irradiance: number,
) {
  const strength = daylightUniforms.ultraDimRoom.value
  const dayE = rooms[room]?.dayE ?? 0
  if (strength <= 0 || dayE <= 0) return 0
  const daylit = (dayE * 0.5 * (portalGain.value + bounceGain.value)) / irradiance
  const dim = MathUtils.smoothstep(indoorEV(irradiance), 0.95, 1.3)
  return strength * dim * MathUtils.smoothstep(daylit, 0.2, 0.7)
}

/**
 * Eases the fill, and the mood of the lamps, towards what `room` needs. Returns the stops that go
 * with the fill and whether both have settled. The meter reads neither: it would take the light
 * back. One fill serves every room in view, so walls stay continuous through a doorway.
 */
export function openDimRoom(rooms: RoomLighting, room: number, irradiance: number, gain: number) {
  const { ultraRoomFill, ultraFillFloor, ultraLampMood } = daylightUniforms
  const fill = ultraRoomFill.value
  const mood = lowLit(rooms, room)
  const share = dimRoomShare(rooms, room, irradiance)
  target.set(0, 0, 0, FILL * share)
  let floor = ultraFillFloor.value
  if (share > 0) {
    const { portals, centroid } = rooms.rooms[room]!
    floor = centroid.y
    // Windows facing each other cancel out: neither wall is then the dark one.
    let glass = 0
    for (const { kind, width, height, gain: open, normal } of portals) {
      if (kind === 1) continue
      const area = width * height * open
      glass += area
      target.x += normal.x * area
      target.z += normal.z * area
    }
    const scale = glass > 0 ? (RETURN * share) / glass : 0
    target.x *= scale
    target.z *= scale
  }
  for (const axis of ['x', 'z', 'w'] as const)
    fill[axis] = adaptAndSnapDaylightValue(fill[axis], target[axis], gain, DAYLIGHT_EV_SETTLE_EPS)
  ultraFillFloor.value = adaptAndSnapDaylightValue(
    ultraFillFloor.value,
    floor,
    gain,
    DAYLIGHT_EV_SETTLE_EPS,
  )
  ultraLampMood.value = adaptAndSnapDaylightValue(
    ultraLampMood.value,
    mood,
    gain,
    DAYLIGHT_EV_SETTLE_EPS,
  )
  return {
    stops: (LIFT_EV * fill.w) / FILL,
    settled: fill.equals(target) && ultraFillFloor.value === floor && ultraLampMood.value === mood,
  }
}

/**
 * How low its author lit `room`, 0 to 1, on an Ultra night. A hall is lit by the number of its
 * fittings: the level of each says nothing about its mood.
 */
function lowLit({ rooms }: RoomLighting, room: number) {
  let level = 0
  let lit = 0
  if (daylightUniforms.ultraNightGlow.value > 0)
    for (const { on, candela } of rooms[room]?.lamps ?? []) {
      // A stand-in for the fittings a room lacks has no authored level.
      if (!on || candela === undefined) continue
      level += candela
      lit++
    }
  if (!lit) return 0
  return (1 - MathUtils.smoothstep(level / lit, MOOD_FULL, MOOD_NONE)) * (1 - rooms[room]!.hall)
}

/**
 * What an Ultra night takes off the meter in a room its author lit low, in stops (0 or less). The
 * meter would give that light back, and lamp levels are compressed before they reach it.
 */
export function lampMood(rooms: RoomLighting, room: number) {
  const low = lowLit(rooms, room)
  return low && MOOD_EV * daylightUniforms.ultraNightGlow.value * low
}

/**
 * Gain on the light between a room's surfaces: exactly 1 while no room is opened up. `low` adds that
 * of the lower room, on what looks up.
 */
export function roomFillNode(
  position: Node<'vec3'>,
  normal: Node<'vec3'>,
  low = false,
): Node<'float'> {
  const { ultraRoomFill, ultraFillFloor } = daylightUniforms
  const height = position.y.sub(ultraFillFloor)
  const upper = smoothstep(FILL_FROM, FILL_TO, height)
  // The relief of a normal map would turn a lower wall into a checkerboard.
  const reach = low ? upper.max(lookingUp(height, negateOnBackSide(normalWorldGeometry).y)) : upper
  return dot(vec4(normal, 1), ultraRoomFill).max(0).mul(reach).add(1)
}

const lookingUp = (height: Node<'float'>, up: Node<'float'>) =>
  smoothstep(LOW_FROM, LOW_TO, height).mul(smoothstep(0, LOW_TILT, up))

/** How far the room is opened up, 0 to 1. Never at night. */
export const roomOpened: Node<'float'> = daylightUniforms.ultraRoomFill.w.div(FILL)

/** The share of `lookingUp`, for the trace of the distance field. */
export const LOOKING_UP_WGSL = `
fn lookingUp(height:f32, up:f32) -> f32 {
  return smoothstep(${LOW_FROM}, ${LOW_TO}, height) * smoothstep(0.0, ${LOW_TILT}, up);
}`
