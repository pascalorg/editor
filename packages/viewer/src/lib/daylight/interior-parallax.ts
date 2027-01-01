import {
  abs,
  cos,
  dot,
  exp,
  Fn,
  float,
  If,
  int,
  Loop,
  max,
  min,
  mix,
  select,
  smoothstep,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { roomFurnitureNode } from './interior-parallax-furniture'
import { LAMP_BOUNCED } from './room-bounce'
import { daylightRooms, ROOM_HEADER_STRIDE } from './rooms'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

/**
 * The room behind a far pane, drawn on the pane: the view ray is followed into the room's own box
 * and the ceiling, floor or wall it meets is shaded there. All of it is arithmetic on the tables the
 * room map already binds. The box is the room's and stands still in the world, so panes side by side
 * look into one room: a mullion hides a strip of it and a curved wall of glass cuts no facets.
 */

/** Matt finishes, linear. */
const PLASTER = [0.82, 0.78, 0.71] as const
const WALL = [0.68, 0.6, 0.51] as const
const OAK = [0.34, 0.23, 0.15] as const
const STONE = [0.42, 0.39, 0.35] as const
const LINEN = [0.78, 0.72, 0.62] as const
const JOINERY = [0.24, 0.16, 0.105] as const

/** Downlights stand about this far apart, pictures along the walls about that far (m). */
const LAMP_PITCH = 2.4
const BAY_PITCH = 3.2
/** Radius of a downlight, and how much brighter than a white wall beside it its lens is. */
const LENS_M = 0.09
const LENS_GAIN = 18
/** Drapes hang this deep inside the glass, on the walls that meet it. */
const DRAPE_M = 0.55
/** Sheer curtains hide this much of a room, by room. A tower without them reads as a doll's house. */
const SHEER = [0, 0.25] as const
/** Lamplight a room's surfaces share, in the table's units, that looks half as bright as a full one. */
const DIM_ROOM = 0.15
/** Further in than `openingRoomNode` looks: glass that leans out overhangs its room. */
const OVERHANG_M = 1.6

export const HIT_CEILING = 0
export const HIT_FLOOR = 1
/** Walls square to x, and to z. */
export const HIT_WALL_X = 2
export const HIT_WALL_Z = 3

/** A side of the room in whole pitches, so fixtures stand in from both of its walls. */
const pitchOf = (side: Float, about: number) => side.div(max(side.div(about).round(), 1))

/** Metres to the middle of the nearest pitch. Continuous: it folds where two pitches meet. */
const toMiddle = (x: Float, pitch: Float) => abs(x.sub(x.div(pitch).floor().add(0.5).mul(pitch)))

/** 0 to 1 from a whole number. In floats, so that a test can run it. */
const random = Fn(([index]: [Float]) => {
  const part = (x: Float) => x.sub(x.floor())
  const seed = part(index.mul(0.1031).add(0.17)).toVar()
  seed.mulAssign(seed.add(33.33))
  seed.mulAssign(seed.add(seed))
  return part(seed)
})

/**
 * Where a ray from `origin` leaves the box: xyz from its low corner in metres, w the distance. An
 * origin outside the box starts from the nearest point of it, so that glass proud of its wall, or
 * leaning out, still looks in.
 */
export const roomExitNode = Fn(([origin, ray, low, size]: [Vec3, Vec3, Vec3, Vec3]) => {
  const start = origin.sub(low).clamp(size.mul(0.001), size.mul(0.999)).toVar()
  const ahead = (slope: Float) => select(slope.greaterThan(0), float(1), float(0))
  const towards = vec3(ahead(ray.x), ahead(ray.y), ahead(ray.z)).toVar()
  // A ray along a face never meets it: keep the divisor off zero, on its own side.
  const slope = max(abs(ray), 1e-5).mul(towards.mul(2).sub(1))
  const reach = size.mul(towards).sub(start).div(slope).toVar()
  const distance = min(reach.x, min(reach.y, reach.z)).toVar()
  return vec4(start.add(ray.mul(distance)).clamp(vec3(0), size), distance)
})

/** Which face `hit` lies on, as one of the `HIT_` codes. */
export function roomFaceNode(hit: Vec3, ray: Vec3, size: Vec3): Float {
  const gap = min(hit, size.sub(hit))
  const wall = select(gap.x.lessThan(gap.z), float(HIT_WALL_X), float(HIT_WALL_Z))
  const slab = select(ray.y.greaterThan(0), float(HIT_CEILING), float(HIT_FLOOR))
  return select(gap.y.lessThan(min(gap.x, gap.z)), slab, wall)
}

export type RoomView = {
  /** Its row in the tables, for its furniture. */
  room: Node<'int'>
  origin: Vec3
  /** Unit, from the eye. */
  ray: Vec3
  low: Vec3
  size: Vec3
  /** Cosine between the ray and the pane's normal. */
  facing: Float
  /** Metres a pixel spans on the pane. */
  texel: Float
  /** Tint the room's own finishes give the light, 1 on average. */
  hue: Vec3
  /** Tells one room's furnishing from the next. */
  seed: Float
  /** Radiance of a white wall under the room's lamps, and under the daylight from its windows. */
  lamp: Vec3
  day: Vec3
}

/** The room as seen along the ray: radiance on the scale of `lamp` and `day`. */
export function roomInteriorNode(view: RoomView): Vec3 {
  return Fn(() => {
    const { ray, size, lamp, day, hue: finish } = view
    // No two rooms are finished or furnished alike, or a tower of them reads as a pattern.
    const furnished = random(view.seed.add(11.9)).toVar()
    const exit = roomExitNode(view.origin, ray, view.low, size).toVar()
    const hit = exit.xyz
    const face = roomFaceNode(hit, ray, size).toVar()
    const depth = exit.w.mul(view.facing).toVar()
    // Relief finer than a pixel fades to its mean before it can shimmer.
    const fine = smoothstep(0.03, 0.14, view.texel).oneMinus().toVar()

    // Downlights in a grid that fits the room. `off` is how far the nearest one stands.
    const pitch = vec2(pitchOf(size.x, LAMP_PITCH), pitchOf(size.z, LAMP_PITCH)).toVar()
    const off = vec2(toMiddle(hit.x, pitch.x), toMiddle(hit.z, pitch.y)).toVar()
    const off2 = dot(off, off).toVar()

    const albedo = vec3(0).toVar()
    const lit = float(0).toVar()
    const lens = float(0).toVar()
    /** Metres to the nearest edges of the face: corners see less of the room. */
    const edge = vec2(0).toVar()
    /** Metres below the ceiling of its storey. */
    const under = float(0).toVar()

    If(face.lessThan(HIT_FLOOR + 0.5), () => {
      edge.assign(min(hit.xz, size.xz.sub(hit.xz)))
      If(face.lessThan(0.5), () => {
        albedo.assign(vec3(...PLASTER).mul(mix(vec3(1), finish, 0.4)))
        // A coffer: a shaded ring around each lens. The ceiling itself has only bounced light.
        const ring = smoothstep(0.02, 0.2, off2).oneMinus().mul(fine)
        lit.assign(float(0.42).sub(ring.mul(0.16)))
        // A lens under a pixel keeps its light by spreading it.
        const radius = max(view.texel.mul(0.8), LENS_M).toVar()
        const share = float(LENS_M).div(radius)
        lens.assign(
          smoothstep(radius.mul(0.6), radius.mul(1.25), off2.sqrt())
            .oneMinus()
            .mul(share.mul(share).mul(LENS_GAIN)),
        )
      }).Else(() => {
        const stone = select(random(view.seed.add(23.1)).lessThan(0.35), float(1), float(0))
        albedo.assign(mix(vec3(...OAK), vec3(...STONE), stone).mul(finish))
        const pool = float(1).div(off2.mul(1.1).add(1))
        // Boards mirror the ceiling a little at a low angle.
        const sheen = abs(ray.y).oneMinus().pow(4).mul(0.5)
        // Lamps overlap on the floor: hardly a pool shows, or a grid of them reads as tiles.
        lit.assign(pool.mul(0.15).add(0.68).add(sheen))
      })
    }).Else(() => {
      const acrossX = face.lessThan(HIT_WALL_X + 0.5)
      const along = select(acrossX, hit.z, hit.x).toVar()
      const length = select(acrossX, size.z, size.x).toVar()
      // Each downlight's cone opens down the real full-height wall from the ceiling to the floor,
      // without splitting double-height rooms into artificial mid-wall bands.
      const gallery = float(0)
      const rise = hit.y.toVar()
      const drop = size.y.sub(rise).toVar()
      edge.assign(vec2(min(along, length.sub(along)), rise))
      under.assign(drop)
      const beside = select(acrossX, off.y, off.x)
      const reach = max(drop.sub(0.15), 0)
      const cone = exp(beside.mul(beside).div(reach.mul(0.9).add(0.75).pow(2)).negate())
      const wash = cone.mul(smoothstep(0, 0.3, drop)).div(reach.mul(0.4).add(1))
      lit.assign(wash.mul(1.3).add(0.4))

      // Along the walls: in some bays a picture, as faint as one is through glass from a street.
      const span = pitchOf(length, BAY_PITCH).toVar()
      const place = along.div(span).floor().add(gallery.mul(17)).add(face.mul(41)).add(view.seed)
      const hung = select(
        random(place.add(3.7)).lessThan(mix(0.12, 0.4, furnished)),
        float(1),
        float(0),
      )
      const wide = mix(0.4, 0.8, random(place.add(19.3)))
      const soft = view.texel.add(0.12).toVar()
      const inside = (distance: Float, half: number | Float) =>
        smoothstep(soft.negate().add(half as Float), soft.add(half as Float), distance).oneMinus()
      const canvas = inside(toMiddle(along, span), wide)
        .mul(inside(abs(rise.sub(1.6)), 0.45))
        .mul(hung)
        .mul(0.25)
      const paint = mix(
        vec3(0.5, 0.36, 0.25),
        vec3(0.24, 0.29, 0.32),
        smoothstep(0.35, 0.65, random(place)),
      )
      const trim = inside(rise, 0.05).mul(fine).mul(0.4)
      const plaster = vec3(...WALL)
        .mul(finish)
        .mul(mix(0.9, 1.08, random(view.seed.add(31.7))))
      const dressed = mix(mix(plaster, vec3(...JOINERY), trim), paint, canvas).toVar()

      // Drapes stacked where a wall meets the glass, in folds.
      const folds = cos(depth.mul(62)).mul(0.22).mul(fine).add(0.86)
      const drape = smoothstep(DRAPE_M * 0.8, DRAPE_M, depth).oneMinus()
      albedo.assign(mix(dressed, vec3(...LINEN).mul(folds), drape))
    })

    const corner = exp(edge.mul(-1.6)).mul(0.36).oneMinus()
    const open = corner.x.mul(corner.y)
    // A cove: light hidden along the top of the walls, on the ceiling and down from it. The floor of
    // a room has none.
    const cove = select(
      face.lessThan(0.5),
      exp(min(edge.x, edge.y).mul(-1.7)),
      select(face.lessThan(HIT_FLOOR + 0.5), float(0), exp(under.mul(-1.3))),
    )
    lit.addAssign(cove.mul(0.8))
    // Daylight comes in with the eye and dies away towards the back of the room.
    const sun = (deep: Float) => day.mul(float(1).div(deep.mul(0.4).add(1)))
    const room = albedo
      .mul(lamp.mul(lit).add(sun(depth)))
      .mul(open)
      .toVar()

    // What really stands there passes in front of the walls as the eye moves.
    const tone = vec3(...WALL)
      .mul(finish)
      .mul(0.7)
    const pieces = roomFurnitureNode(view.room, view.origin, ray, exit.w, tone)
    const stands = pieces.light.mul(lamp.add(sun(pieces.distance.mul(view.facing))))
    room.assign(room.mul(pieces.shade).add(lamp.mul(lens)).mul(pieces.cover.oneMinus()).add(stands))

    // Drapes drawn aside at both ends of the glass, lit from the room behind them.
    const start = view.origin.sub(view.low).clamp(vec3(0), size).toVar()
    const aside = min(start.xz, size.xz.sub(start.xz))
    const end = max(aside.x, aside.y).toVar()
    const pleat = cos(end.mul(46)).mul(0.14).mul(fine).add(0.9)
    const drawn = smoothstep(DRAPE_M * 0.7, DRAPE_M * 1.5, end)
      .oneMinus()
      .mul(0.8)
    const linen = vec3(...LINEN)
      .mul(finish)
      .mul(pleat)
      .mul(lamp.mul(0.42).add(day.mul(0.8)))
    const folds = cos(start.x.add(start.z).mul(21)).mul(0.03).mul(fine).add(1)
    const height = start.y.div(size.y)
    const sheer = vec3(...LINEN)
      .mul(finish)
      .mul(folds)
      .mul(lamp.mul(mix(0.6, 1, height)).add(day.mul(0.4)))
    const veil = mix(SHEER[0], SHEER[1], random(view.seed.add(47.3)))
    return mix(mix(room, sheer, veil), linen, drawn)
  })()
}

/** The room a pane belongs to, or -1. Emits the lookup once: only panes that miss look further in. */
export const paneRoomNode = Fn(([position, normal]: [Vec3, Vec3]) => {
  const room = int(-1).toVar()
  Loop({ start: int(0), end: int(3), type: 'int', condition: '<' }, ({ i }) => {
    If(room.lessThan(0), () => {
      // Resolve the step before the nested map loops reuse the TSL index.
      const probe = position.sub(normal.mul(float(i).mul(OVERHANG_M / 2))).toVar()
      room.assign(daylightRooms.openingRoomNode(probe, normal))
    })
  })
  return room
})

/**
 * What the tables tell of a room's finishes and lamps: its hue in xyz, its level in w. `bounce`, the
 * light its lamps' `glow` leaves on its surfaces, holds the hue of its real walls, floor and
 * furniture: no tint while they are not measured, or with the lamps off. `level` is the lamplight its surfaces share, so a room half switched off is dimmer.
 */
export const roomFinishNode = Fn(([bounce, glow]: [Vec3, Vec3]) => {
  const luma = (c: Vec3) => dot(c, vec3(0.2126, 0.7152, 0.0722))
  const level = luma(bounce).toVar()
  const finish = vec3(1).toVar()
  If(level.greaterThan(1e-5).and(luma(glow).greaterThan(1e-5)), () => {
    const turned = bounce.div(level).div(max(glow.div(luma(glow)), 0.02))
    // The lamps carry a third of the hue themselves (`LAMP_BOUNCED`): the power gives it back.
    const hue = turned
      .clamp(0.3, 3)
      .pow(vec3(1 / (1 - LAMP_BOUNCED)))
      .toVar()
    finish.assign(hue.div(luma(hue)).clamp(0.35, 2))
  })
  return vec4(finish, level.div(level.add(DIM_ROOM)).mul(2))
})

/** The box of `room` in the world as it stands now. */
export function roomBoxNode(room: Node<'int'>) {
  const read = daylightRooms.map.lut.roomTexel
  const base = int(room).mul(ROOM_HEADER_STRIDE).toVar()
  const low = read(base.add(4)).toVar()
  // Exploded views lift a level without rebuilding its rooms.
  const lift = daylightRooms.map.levelTexel1(read(base.add(2)).z).z
  return {
    low: low.xyz.add(vec3(0, lift, 0)) as Vec3,
    size: read(base.add(5)).xyz as Vec3,
    /** Lamplight its surfaces share, in their own hue. */
    bounce: read(base.add(3)).xyz as Vec3,
  }
}
