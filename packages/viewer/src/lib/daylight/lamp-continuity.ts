import { type Camera, Frustum, MathUtils, Matrix4, Sphere, type Vector3 } from 'three'
import type { RoomLamp } from './rooms'

/**
 * Which lamps of a room hold its few shadow spots, and how brightly each spot shines while they
 * change hands. A table lamp's spot hangs centimetres over the wood and draws most of its pool, so
 * handing the spot on in one frame reads as the lamp going out.
 */

/** The strongest a spot shines, whatever its lamp. */
const SPOT_MAX = 7
/** How far under its lamp a spot hangs, clear of the shade. */
export const SPOT_DROP = 0.18
/** One fade, out or in. */
const FADE_SECONDS = 0.45
/** A lamp nearer than this counts as this near. On Ultra the lamp one walks up to must win. */
const NEAR = 3
const NEAR_ULTRA = 2
/** What holding a spot is worth, so nearly equal lamps do not trade it back and forth. */
const HOLD = 1.35

/**
 * Ultra: a pool in view is hard to take away. Replayed on halls of table lamps and brighter ceiling
 * lamps, a table lamp then keeps its pool from 1 m to 8 m.
 */
const SEEN_HOLD = 3
/**
 * Ultra: what a lamp out of view counts for. HOLD must outweigh it, or turning the head on the spot
 * trades spots between lamps equally near.
 */
const UNSEEN = 0.75

/** A spot's lamp. At level 0 the spot is free, but its shadow map still shows this lamp's room. */
export type SpotHold = {
  lamp: RoomLamp
  room: number
  floor: number
  /** Names the lamp for the shadow cache. */
  owner: string
  /** 0…1 through a fade. */
  level: number
}

export type SpotFrame = {
  /** The enclosed room the eye is in, or -1. */
  room: number
  floor: number
  eye: Vector3
  /** What the camera sees, to favour lamps in view (Ultra). */
  view?: Frustum
  /** Only the first spot casts a shadow: it goes to the strongest lamp. */
  oneShadow: boolean
  /**
   * How the camera got here from the last frame. Spots start to fade only on a walk: what a switch or
   * an edit changes around a still eye shows at once, and so does everything after a cut.
   */
  motion: 'still' | 'walk' | 'cut'
  delta: number
  lampsOf: (room: number) => readonly RoomLamp[] | undefined
  strength: (lamp: RoomLamp) => number
  /**
   * Set while the view moves and no handover may start: aiming a spot at another lamp redraws its
   * shadow map. A lit spot then keeps its lamp, wherever that lamp hangs.
   */
  keep?: {
    /** The current object of a lamp that still shines, or nothing after an edit to it. */
    current: (lamp: RoomLamp) => RoomLamp | undefined
    /** A kept spot should go to another lamp: the next still frame has to be drawn. */
    waiting: () => void
  }
}

const _projection = new Matrix4()
const _frustum = new Frustum()
const _sphere = new Sphere()

export function viewOf(camera: Camera): Frustum {
  _projection.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse)
  return _frustum.setFromProjectionMatrix(
    _projection,
    camera.coordinateSystem,
    camera.reversedDepth,
  )
}

/** A rebuild of the rooms replaces their lamp objects, not the lamps. */
const same = (a: RoomLamp, b: RoomLamp) =>
  a === b || (a.itemId === b.itemId && a.position.equals(b.position))

/** The lamp and the floor under it. */
function inView(view: Frustum, { position }: RoomLamp, floor: number) {
  _sphere.radius = Math.max(0.5, (position.y - floor) / 2)
  _sphere.center.copy(position)
  _sphere.center.y -= _sphere.radius
  return view.intersectsSphere(_sphere)
}

/** Moves `holds` on by a frame. True while a spot is fading. */
export function updateSpotHolds(holds: (SpotHold | undefined)[], frame: SpotFrame): boolean {
  const { room, floor, eye, view, lampsOf, strength } = frame
  const lit = (lamp: RoomLamp, base: number) =>
    lamp.on && strength(lamp) > 0 && lamp.position.y > base + SPOT_DROP
  const lamps = lampsOf(room) ?? []
  const candidates = lamps.filter((lamp) => lit(lamp, floor))
  const isFading = () => holds.some((hold) => hold && hold.level > 0 && hold.level < 1)
  const eases = frame.motion === 'walk' || (frame.motion === 'still' && isFading())
  const step = eases ? Math.min(frame.delta, 0.1) / FADE_SECONDS : 1
  // In an unlit gap there is no lamp to hand the spots to: they fade as on any walk.
  const keep = candidates.length ? frame.keep : undefined
  const kept: RoomLamp[] = []

  for (const hold of holds) {
    if (!hold) continue
    const still = hold.level > 0 ? keep?.current(hold.lamp) : undefined
    if (still) {
      hold.lamp = still
      kept.push(still)
      continue
    }
    const here = candidates.find((lamp) => same(lamp, hold.lamp))
    if (here) {
      Object.assign(hold, { lamp: here, room, floor })
      continue
    }
    // Walking out of a room fades its lamps, for whoever looks back in.
    const left =
      eases && hold.room !== room && hold.level > 0
        ? lampsOf(hold.room)?.find((lamp) => same(lamp, hold.lamp))
        : undefined
    if (left && lit(left, hold.floor)) hold.lamp = left
    else hold.level = 0
  }

  const holderOf = (lamp: RoomLamp) => holds.find((hold) => hold?.level && hold.lamp === lamp)
  const scores = new Map<RoomLamp, number>()
  for (const lamp of candidates) {
    const holder = holderOf(lamp)
    const held = holder && (!frame.oneShadow || holder === holds[0])
    const nearness = 1 / Math.max(view ? NEAR_ULTRA : NEAR, lamp.position.distanceTo(eye))
    if (!view) {
      scores.set(lamp, strength(lamp) * nearness * (held ? HOLD : 1))
      continue
    }
    const seen = inView(view, lamp, floor)
    const drawn = Math.min(SPOT_MAX, strength(lamp)) * (seen ? 1 : UNSEEN)
    scores.set(lamp, drawn * nearness * (held ? (seen ? SEEN_HOLD : HOLD) : 1))
  }
  const ranked = candidates.sort((a, b) => scores.get(b)! - scores.get(a)!)
  let wanted = ranked.slice(0, holds.length)
  if (kept.some((lamp) => !wanted.includes(lamp))) keep?.waiting()
  if (kept.length)
    wanted = [...kept, ...ranked.filter((lamp) => !kept.includes(lamp))].slice(0, holds.length)

  for (const hold of holds) {
    if (!hold?.level) continue
    hold.level = MathUtils.clamp(hold.level + (wanted.includes(hold.lamp) ? step : -step), 0, 1)
  }
  for (const lamp of wanted) {
    if (holderOf(lamp)) continue
    // Coming back to a lamp whose shadow map a dark spot still has costs no redraw.
    let slot = holds.findIndex((hold) => hold?.level === 0 && same(hold.lamp, lamp))
    if (slot < 0)
      slot = holds.findIndex(
        (hold) => !hold?.level && !wanted.some((other) => hold && same(hold.lamp, other)),
      )
    if (slot < 0) continue
    const owner = lamp.itemId ?? `${room}:${lamps.indexOf(lamp)}`
    holds[slot] = { lamp, room, floor, owner, level: step }
  }
  if (frame.oneShadow && !kept.length) {
    const strongest = holds.findIndex((hold) => hold?.level && hold.lamp === wanted[0])
    if (strongest > 0) [holds[0], holds[strongest]] = [holds[strongest], holds[0]]
  }
  return isFading()
}

/** How strongly a lamp's spot shines at this point of its fade. */
export const spotIntensity = (strength: number, level: number) =>
  Math.min(SPOT_MAX, strength) * MathUtils.smoothstep(level, 0, 1)
