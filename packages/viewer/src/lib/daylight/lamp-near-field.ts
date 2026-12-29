import { MathUtils, type Vector3 } from 'three'
import { dot, float, max, mix, normalWorld, smoothstep, vec3 } from 'three/tsl'
import type { Node } from 'three/webgpu'
import { SPOT_DROP } from './lamp-continuity'
import { pointInPolygon } from './polygon'
import { daylightUniforms } from './runtime'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>
type LampSite = { position: Vector3; spot?: object }
type LampRoom = { zone: { polygon: [number, number][] }; ceilingY: number }

/** Lamps have a size (shade/diffuser): never evaluate the inverse square closer than ~0.8 m. */
export const LAMP_MIN_D2 = 0.64
/** Fixtures emit mainly down and sideways, so the ceiling slab above a lamp doesn't blow out. */
const UPLIGHT = 0.22
/**
 * That cut spares a slab within arm's reach. A vault or truss far over a chandelier has nothing to
 * blow out, so the cut opens with the metres between them. Exactly `UPLIGHT` up to 2.5 m. Opening
 * any sooner than 10 m outruns the inverse square: a dark band runs along the walls of a nave.
 */
const VAULT_UPLIGHT = 0.65
const VAULT_RISE = [2.5, 10] as const

/**
 * The graze of a wall lamp on its own wall: what the inverse square holds between 25 and 80 cm,
 * which the floor above leaves out. Fitted to a render of two opal globes on a tiled wall.
 */
const GRAZE_GAIN = 0.12
const GRAZE_MIN_D2 = 0.06
/** Its own soft limit: raising the shared one would brighten every room with several lamps. */
const GRAZE_MAX_E = 16

/**
 * The pool of light right behind a globe on an Ultra night, brighter than display white: the wall
 * burns to the globe's own white there, and its outline melts into the glare. Gone 25 cm along the
 * wall from a globe mounted 10 cm off it: any wider, and it swallows the fitting and the tiles
 * around it.
 */
const POOL_GAIN = 0.18
const POOL_REACH2 = 0.0725
const POOL_MIN_D2 = 0.01

/** From this close a globe no longer mirrors as a point: its radius widens the highlight. */
const GLOBE_RADIUS = 0.05
const GLINT_MIN_D2 = 0.0225

/**
 * 1 for a bare lamp mounted on a wall, 0 from 60 cm out. A ceiling fixture beside a wall keeps the
 * ceiling's cut, and an open side shared by two rooms of `rooms` is no wall.
 */
export function wallShare({ position: { x, y, z }, spot }: LampSite, rooms: readonly LampRoom[]) {
  const inside = (px: number, pz: number) =>
    rooms.some((room) => pointInPolygon(px, pz, room.zone.polygon))
  let share = 0
  if (spot) return share
  for (const { zone, ceilingY } of rooms) {
    const below = MathUtils.smoothstep(ceilingY - y, 0.15, 0.35)
    let [ax, az] = zone.polygon.at(-1) ?? [0, 0]
    for (const [bx, bz] of zone.polygon) {
      const [ex, ez] = [bx - ax, bz - az]
      const length = Math.hypot(ex, ez) || 1
      const t = MathUtils.clamp(((x - ax) * ex + (z - az) * ez) / length ** 2, 0, 1)
      const [px, pz] = [ax + ex * t, az + ez * t]
      const near = 1 - MathUtils.smoothstep(Math.hypot(x - px, z - pz), 0.35, 0.6)
      if (near * below > share) {
        const [nx, nz] = [(-ez / length) * 0.1, (ex / length) * 0.1]
        if (!(inside(px + nx, pz + nz) && inside(px - nx, pz - nz))) share = near * below
      }
      ;[ax, az] = [bx, bz]
    }
  }
  return share
}

const ceilingShare = (normal: Vec3) => smoothstep(0.35, 0.75, normal.y.negate())

/**
 * Share of a lamp's light that goes towards a point. `toLamp` is the unit direction back to it, and
 * `distance` the metres along it: without them, the point counts as close. A wall lamp lights its
 * wall upwards in full, and the ceiling over it no more than any other lamp.
 */
export function lampDistribution(
  toLamp: Vec3,
  wall: Float,
  normal: Vec3 = normalWorld,
  distance: Float = float(0),
) {
  const open = wall.mul(daylightUniforms.ultraCloseLight).mul(ceilingShare(normal).oneMinus())
  const rise = toLamp.y.negate().mul(distance)
  const over = mix(float(UPLIGHT), float(VAULT_UPLIGHT), smoothstep(...VAULT_RISE, rise))
  const up = mix(over, float(1), open)
  return mix(float(1), up, smoothstep(0.05, 0.55, toLamp.y.negate()))
}

/** What the floor above leaves out within 80 cm of a wall lamp. Exactly 0 below Ultra. */
const closeUp = (d2: Float, floor: number, wall: Float) =>
  d2
    .max(floor)
    .reciprocal()
    .sub(d2.max(LAMP_MIN_D2).reciprocal())
    .mul(wall.mul(daylightUniforms.ultraCloseLight))

/** The glare of a wall lamp on its wall. Exactly 0 by day, in a room lit low and below Ultra. */
function glarePool(d2: Float, wall: Float) {
  const { ultraCloseLight, ultraNightGlow, ultraLampMood } = daylightUniforms
  const glare = wall.mul(ultraCloseLight).mul(ultraNightGlow).mul(ultraLampMood.oneMinus())
  const near = d2.div(POOL_REACH2).oneMinus().max(0)
  return near.div(d2.max(POOL_MIN_D2)).mul(glare).mul(POOL_GAIN)
}

/** What a wall lamp adds to its wall, per unit of intensity. A ceiling just above it gets no glare. */
export const lampGraze = (d2: Float, facing: Float, wall: Float, normal: Vec3 = normalWorld) =>
  closeUp(d2, GRAZE_MIN_D2, wall)
    .mul(GRAZE_GAIN)
    .add(glarePool(d2, wall).mul(ceilingShare(normal).oneMinus()))
    .mul(facing.max(0))

/** The cone of a room's shadow spots (see lights.tsx): cosines of its edge and of its full core. */
const SPOT_EDGE = Math.cos(Math.PI * 0.44)
const SPOT_CORE = Math.cos(Math.PI * 0.44 * 0.15)

/**
 * The pool at the foot of a lamp standing on a table, per unit of intensity: the one its shadow spot
 * draws, for every lamp of a room and not just the three with a spot. Strictly confined to upward-
 * facing surfaces under non-wall lamps so wall sconces never get a false band 18 cm below them.
 * Exactly 0 below Ultra. `toLamp` is in metres.
 */
export function lampTablePool(toLamp: Vec3, wall: Float, normal: Vec3 = normalWorld) {
  const source = toLamp.sub(vec3(0, SPOT_DROP, 0))
  const d2 = dot(source, source)
  const dir = source.div(d2.max(1e-6).sqrt())
  const horizontal = smoothstep(0.6, 0.85, normal.y)
  return smoothstep(SPOT_EDGE, SPOT_CORE, dir.y)
    .div(d2.max(0.01))
    .mul(dot(normal, dir).max(0))
    .mul(horizontal)
    .mul(wall.oneMinus())
    .mul(smoothstep(0.3, 0.4, toLamp.y).oneMinus())
    .mul(daylightUniforms.ultraCloseLight)
}

/** GGX highlight of a lamp for a unit of light. `a` is the squared roughness. */
export function lampLobe(normal: Vec3, view: Vec3, toLamp: Vec3, a: Float) {
  const a2 = a.mul(a)
  const h = toLamp.add(view)
  const facing = max(dot(normal, h.div(max(dot(h, h).sqrt(), 1e-4))), 0)
  const denom = facing.mul(facing).mul(a2.sub(1)).add(1)
  const ndf = a2.div(max(denom.mul(denom).mul(Math.PI), 1e-4))
  return ndf.mul(max(dot(normal, toLamp), 0)).div(a.mul(2).add(1))
}

/** The highlight a wall lamp at `distance` adds to its wall, per unit of intensity. */
export function lampGlint(
  normal: Vec3,
  view: Vec3,
  toLamp: Vec3,
  distance: Float,
  a: Float,
  wall: Float,
) {
  const wide = a.add(float(GLOBE_RADIUS / 2).div(distance)).min(0.95)
  return closeUp(distance.mul(distance), GLINT_MIN_D2, wall).mul(
    lampLobe(normal, view, toLamp, wide),
  )
}

/** E' = Emax·(1 − e^(−E/Emax)), on luminance, hue kept: hot spots compress, never blow out. */
export function softClampLight(e: Vec3, max: Float | number) {
  const limit = typeof max === 'number' ? float(max) : max
  const L = dot(e, vec3(0.2126, 0.7152, 0.0722)).max(1e-5)
  const Lc = limit.mul(float(1).sub(L.div(limit).negate().exp()))
  return e.mul(Lc.div(L))
}

export const softClampGraze = (e: Vec3) => softClampLight(e, GRAZE_MAX_E)

/** A reflection never outshines the globe it shows. */
export const softClampGlint = (e: Vec3) =>
  softClampLight(e, daylightUniforms.emitterDisplay.mul(daylightUniforms.emitterExpInv))
