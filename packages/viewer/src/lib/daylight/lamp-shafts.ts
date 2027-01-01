import { Color, MathUtils, Vector3 } from 'three'
import { hallShare } from './hall-light'
import { balanceLamps, lampBounce, luminance } from './lamp-flux'
import {
  COARSE,
  columnAt,
  columnsOf,
  type DaylightLinks,
  type DaylightRoom,
} from './vertical-daylight'

/** The most lamps a room takes from other storeys: every pixel in it adds up all of them. */
const MAX_CARRIED = 24
/** Less than this share of a room in sight of a lamp is a gap, not a volume they share. */
const MIN_SIGHT = 0.05
/**
 * A room without fittings has a lamp made up for it. One that sees this much of a real lamp, and gets
 * this much light from it, needs none.
 */
const FITTED = { share: 0.5, light: 0.05 } as const
const WHITE = new Color(1, 1, 1)

type HungLamp = {
  position: Vector3
  color: Color
  intensity: number
  range: number
  on: boolean
  spot?: { direction: Vector3; cosOuter: number; cosInner: number }
  /** Set on a lamp's stand-in in the list of another storey, with its part of that `lampE`. */
  carried?: { from: HungLamp; bounce: number; light: number }
}

type LampRoom<L> = DaylightRoom & {
  lamps: L[]
  lampSurfaces?: number
  lampE: number
  lampMeterE?: number
  hall: number
  hallGain: number
}

/** The shader's distance window: 1 at the lamp, 0 from its range on. */
const reachWindow = (distance: number, range: number) =>
  MathUtils.clamp(1 - (distance / range) ** 4, 0, 1) ** 2

/**
 * The open columns between the storeys of a building, for the lamps that hang in them. A lamp lights
 * another storey only where the column it hangs in passes through every floor on the way: beside a
 * hole, or over a floor without one, it stays in its own.
 */
export class LampShafts<L extends HungLamp> {
  /** Per room, the rooms one of its columns is open to below. */
  private readonly below = new Map<number, number[]>()
  private readonly indexOf: Map<string, number>

  constructor(
    private readonly levels: readonly { y: number }[] = [],
    rooms: readonly DaylightRoom[] = [],
    private readonly links?: DaylightLinks,
  ) {
    this.indexOf = new Map(rooms.map(({ zone }, i) => [zone.id, i]))
    for (const [lower, { columns }] of links?.overhead ?? [])
      for (const id of new Set(columns.values())) {
        if (id === null) continue
        const upper = this.indexOf.get(id)!
        const list = this.below.get(upper)
        if (list) list.push(lower)
        else this.below.set(upper, [lower])
      }
  }

  /** The room over `room` at x, z, if nothing parts them there. */
  private above(room: number, x: number, z: number) {
    const overhead = this.links?.overhead.get(room)
    if (!overhead) return undefined
    const { nx, nz, columns } = overhead
    const [i, j] = columnAt(overhead, x, z)
    const at = (a: number, b: number) =>
      a < 0 || b < 0 || a >= nx || b >= nz ? undefined : columns.get(b * nx + a)
    let id = at(i, j)
    // Columns along the outline were not looked at: they are as open as one next to them.
    if (id === undefined)
      for (let k = 0; k < 9 && !id; k++) id = at(i + (k % 3) - 1, j + Math.floor(k / 3) - 1)
    return id ? this.indexOf.get(id) : undefined
  }

  /** The rooms a column passes through from `room` on, nearest first. */
  private column(room: number, x: number, z: number, up: boolean) {
    const passed = [room]
    for (;;) {
      const last = passed.at(-1)!
      const next = up
        ? this.above(last, x, z)
        : this.below.get(last)?.find((lower) => this.above(lower, x, z) === last)
      if (next === undefined) return passed
      passed.push(next)
    }
  }

  private floorOf = (room: DaylightRoom) => this.levels[room.levelIndex]!.y

  /** How much of `passed`'s last room a lamp sees, and the light that brings per unit of intensity. */
  private sight(lamp: L, passed: number[], rooms: readonly DaylightRoom[], up: boolean) {
    const room = rooms[passed.at(-1)!]!
    const y = up ? this.topOf(rooms, passed.at(-1)!) : this.floorOf(room)
    const { min, max } = room.bounds
    const columns = columnsOf(room.zone, [min.x, max.x, min.z, max.z], COARSE, COARSE)
    const ray = new Vector3()
    let seen = 0
    let light = 0
    for (const [x, z] of columns) {
      ray.set(x, y, z).sub(lamp.position)
      const open = passed.slice(1).every((next, k) => {
        const [lower, upper] = up ? [passed[k]!, next] : [next, passed[k]!]
        const t = (this.floorOf(rooms[upper]!) - lamp.position.y) / ray.y
        const at = MathUtils.clamp(t, 0, 1)
        const [px, pz] = [lamp.position.x + ray.x * at, lamp.position.z + ray.z * at]
        return this.above(lower, px, pz) === upper
      })
      if (!open) continue
      const distance = Math.max(ray.length(), 0.8)
      const { spot } = lamp
      const cone = spot
        ? MathUtils.smoothstep(
            ray.dot(spot.direction) / distance,
            spot.cosOuter,
            Math.max(spot.cosInner, spot.cosOuter + 1e-6),
          )
        : 1
      seen += cone
      const facing = 0.22 + (0.78 * Math.abs(ray.y)) / distance
      light += (cone * facing * reachWindow(distance, lamp.range)) / distance ** 2
    }
    const count = Math.max(columns.length, 1)
    return { share: seen / count, light: light / count }
  }

  private topOf(rooms: readonly DaylightRoom[], room: number) {
    return Math.min(rooms[room]!.ceilingY, this.links?.top.get(room) ?? Infinity)
  }

  /**
   * Adds to each space the lamps it sees through the floors open to it, at the level they have in
   * their own, so nothing changes where one storey ends and the next begins. What they bounce is
   * what their own storey returns, fading out towards their range. `groups` are the rooms of each
   * space, which share one list.
   */
  carry(
    rooms: readonly LampRoom<L>[],
    groups: Iterable<readonly number[]>,
    hung: readonly { lamp: L; room: number }[],
    tiered: boolean,
    onCarried: (lamp: L, rooms: readonly number[]) => void,
  ) {
    if (!this.links?.overhead.size || !hung.length) return
    const spaceOf = new Map<number, readonly number[]>()
    for (const group of groups) for (const room of group) spaceOf.set(room, group)
    type Arrival = { lamp: L; from: LampRoom<L>; share: number; light: number; bounce: number }
    const arrivals = new Map<readonly number[], Map<L, Arrival>>()
    for (const { lamp, room } of hung) {
      const { x, y, z } = lamp.position
      for (const up of [false, true]) {
        const passed = this.column(room, x, z, up)
        for (let end = 2; end <= passed.length; end++) {
          const to = passed[end - 1]!
          const gap = up ? this.floorOf(rooms[to]!) - y : y - this.topOf(rooms, to)
          const near = reachWindow(Math.max(gap, 0), lamp.range)
          if (near <= 0) break
          const space = spaceOf.get(to)!
          if (space === spaceOf.get(room) || !rooms[to]!.enclosed) continue
          const { share, light } = this.sight(lamp, passed.slice(0, end), rooms, up)
          if (share < MIN_SIGHT) continue
          const found = arrivals.get(space) ?? new Map<L, Arrival>()
          arrivals.set(space, found)
          if ((found.get(lamp)?.share ?? 0) < share)
            found.set(lamp, { lamp, from: rooms[room]!, share, light, bounce: near })
        }
      }
    }
    const real = new Set(hung.map(({ lamp }) => lamp))
    // Every list is read before any grows: a carried lamp is not carried on.
    const added = Array.from(arrivals, ([space, found]) => {
      const members = space.map((i) => rooms[i]!)
      let list = [...found.values()]
      if (list.length > MAX_CARRIED) {
        const strength = (a: Arrival) => a.lamp.intensity * a.share * a.bounce
        list = list.sort((a, b) => strength(b) - strength(a)).slice(0, MAX_CARRIED)
      }
      const direct = list.reduce((sum, { lamp, light }) => sum + lamp.intensity * light, 0)
      const fitted = direct >= FITTED.light && list.some(({ share }) => share >= FITTED.share)
      const own =
        fitted && !members[0]!.lamps.some((lamp) => real.has(lamp)) ? [] : members[0]!.lamps
      const { surfaces } = balanceLamps(members, [], tiered)
      const brightest = list.reduce((a, b) => (b.lamp.intensity > a.lamp.intensity ? b : a))
      const hall = hallShare(members)
      const lamps = list.map(({ lamp, from, share, light, bounce }) => ({
        ...lamp,
        intensity: lamp.intensity * share,
        carried: {
          from: lamp,
          light: lamp.intensity * light,
          bounce: (bounce * surfaces) / (from.lampSurfaces ?? from.surfaces),
        },
      }))
      return {
        space,
        members,
        lamps,
        surfaces,
        direct,
        own,
        hall: own.length ? members[0]!.hall : hall,
        gain: own.length ? members[0]!.hallGain : brightest.from.hallGain,
      }
    })
    for (const { space, members, own, lamps, surfaces, direct, hall, gain } of added) {
      const all = [...own, ...lamps]
      const bounced = (list: readonly L[]) =>
        luminance(
          lampBounce(
            list.map((lamp) => ({ ...lamp, color: WHITE, on: true })),
            surfaces,
            carriedLevel,
          ),
        )
      const bounce = bounced(all) - bounced(own)
      for (const room of members) {
        const { lampE, lampMeterE = lampE } = own.length ? room : { lampE: 0 }
        room.lampE = lampE + direct
        room.lampMeterE = lampMeterE + direct + bounce
        room.lamps = all
        room.lampSurfaces = surfaces
        room.hall = hall
        room.hallGain = gain
      }
      for (const lamp of lamps) onCarried(lamp, space)
    }
  }
}

/** What a lamp counts for in the light between a room's surfaces. */
export const carriedLevel = ({ intensity, carried }: HungLamp) => intensity * (carried?.bounce ?? 1)

/**
 * What each lamp of a room counts for in its `lampE`. Lamps of other storeys are far off, and bring
 * less of it than their intensity beside the room's own would say.
 */
export function lampParts<L extends HungLamp>({ lamps, lampE }: { lamps: L[]; lampE: number }) {
  if (!lamps.some(({ carried }) => carried)) return (lamp: L) => lamp.intensity
  let own = 0
  let rest = lampE
  for (const { carried, intensity } of lamps)
    if (carried) rest -= carried.light
    else own += intensity
  return ({ carried, intensity }: L) => (carried ? carried.light : (intensity * rest) / own)
}
