import { Color, Data3DTexture, MathUtils, type Texture, Vector3 } from 'three'
import {
  abs,
  cameraPosition,
  color,
  cos,
  dot,
  exp,
  Fn,
  float,
  floor,
  fract,
  fwidth,
  ivec3,
  length,
  max,
  min,
  mix,
  positionWorld,
  pow,
  renderGroup,
  select,
  sin,
  smoothstep,
  sqrt,
  texture3DLoad,
  time,
  uniform,
  vec2,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { CELL_FAR, GRID_FAR } from './ultra-sdf-scene'

type Scalar = Node<'float'>
type RGB = Node<'vec3'>
type UV = Node<'vec2'>

export type WaterCausticsOptions = {
  /** World position of the receiving floor or projected seabed, in metres. */
  world?: RGB
  seconds?: Scalar
  strength?: Scalar | number
  /** Omit for a submerged receiver under a separate reflective surface. */
  surface?: {
    eye?: RGB
    normal?: RGB
    reflection: RGB
    /** Horizontal distance to the pool edge, or water depth for a beach. */
    edgeDistance?: Scalar
  }
}

export const WATER_ABSORPTION = [0.42, 0.14, 0.06] as const
export const WATER_IOR = 1.333

/** Share an eye under water loses per metre along its sight line, red to blue. */
export const VIEW_EXTINCTION = [0.42, 0.12, 0.045] as const
/** Daylight fades slower with depth than a sight line does: light scattered forward still arrives. */
export const DEPTH_EXTINCTION = VIEW_EXTINCTION.map((c) => c * 0.55) as [number, number, number]
const SHALLOW = new Color(0.04, 0.345, 0.4)
const DEEP = new Color(0.006, 0.12, 0.24)

/** The colour water gives back around an eye this deep: turquoise near the surface, then sapphire. */
export function waterTint(depth: number, out: Color): Color {
  return out.lerpColors(SHALLOW, DEEP, MathUtils.smoothstep(depth, 1.5, 18))
}

export function waterTransmittance(depth: Scalar) {
  return exp(vec3(...WATER_ABSORPTION).mul(depth.max(0).negate()))
}

const SAND = color('#ccb794').rgb

/**
 * Colour of a sheet of water `depth` metres deep along a sight line of `path` metres in it, and
 * `seen`, the share of a `drawn` bed that blending lets through. Blending has one share for all
 * colours. It takes the red's, which fades first: what the bed sends up in green and blue past that
 * comes back as sand.
 */
export function waterOverBed({
  depth,
  path,
  bottomLight,
  shallow,
  deep,
  caustics,
  bed,
}: {
  depth: Scalar
  path: Scalar
  /** 0 where the bed is not to be seen, however shallow. */
  bottomLight: Scalar
  shallow: RGB
  deep: RGB
  /** Light the waves focus on the bed, around 0. */
  caustics: RGB
  /** Null without bathymetry. */
  bed: 'drawn' | 'painted' | null
}): { albedo: RGB; seen: Scalar } {
  // Daylight comes down through the water, then back up along the sight line.
  const transmittance = vec3(...VIEW_EXTINCTION)
    .mul(path)
    .add(vec3(...DEPTH_EXTINCTION).mul(depth.max(0)))
    .negate()
    .exp()
    .mul(bottomLight)
    .toVar()
  const sapphire = deep.mul(vec3(0.5, 0.68, 0.6))
  if (!bed) {
    const shelf = shallow.mul(vec3(0.82, 1.38, 1.12))
    return { albedo: mix(sapphire, shelf, transmittance), seen: float(0) }
  }
  const seen = bed === 'drawn' ? transmittance.x : float(0)
  const scatter = mix(shallow.mul(vec3(0.3, 0.64, 0.62)), sapphire, smoothstep(1.2, 9, depth))
  const albedo = scatter
    .mul(path.mul(-0.55).exp().mul(bottomLight).oneMinus())
    .add(SAND.mul(transmittance.mul(caustics.mul(0.5).add(1)).sub(seen)))
    .max(0)
  return { albedo, seen }
}

/** How far red and blue land either side of green, in cells: water bends blue the most. */
const DISPERSION = 0.05

/**
 * The Voronoi F2-F1 gap collapses at cell edges. Bounded site motion keeps the nearest sites local
 * and the 3x3 stencil constant across both shader backends. The gap is signed by which way the edge
 * faces, so red and blue shift to opposite sides of it: one evaluation gives all three channels.
 */
function filaments(p: UV, t: Scalar, footprint?: Scalar): RGB {
  const cell = floor(p)
  const local = fract(p)
  let first: Scalar = float(9)
  let second: Scalar = float(9)
  let near: UV = vec2(0)
  let far: UV = vec2(0)
  for (let z = -1; z <= 1; z++) {
    for (let x = -1; x <= 1; x++) {
      const offset = vec2(x, z)
      const id = cell.add(offset)
      const phase = vec2(dot(id, vec2(2.31, 5.17)), dot(id, vec2(4.73, -1.92)))
      const motion = sin(phase.add(t)).mul(0.24)
      const site = offset.add(0.5).add(motion).sub(local)
      const r2 = dot(site, site)
      const nearest = r2.lessThan(first).select(1, 0)
      far = mix(mix(far, site, r2.lessThan(second).select(1, 0)), near, nearest)
      near = mix(near, site, nearest)
      second = min(second, max(first, r2))
      first = min(first, r2)
    }
  }
  const across = far.sub(near)
  const facing = dot(across, vec2(0.8, 0.6)).div(length(across).max(1e-4))
  const gap = abs(
    second
      .sqrt()
      .sub(first.sqrt())
      .sub(vec3(DISPERSION, 0, -DISPERSION).mul(facing)),
  )
  const pixel = footprint ?? length(fwidth(p))
  const line = smoothstep(vec3(0), vec3(pixel.add(0.105)), gap).oneMinus()
  return line.mul(smoothstep(0.045, 0.32, pixel).oneMinus())
}

const CAUSTIC_SCALE = [1.18, 1.61] as const

/** Two scales of filaments over world XZ, each with its own drift, and the swell that warps them. */
function causticLayers(p: UV, seconds: Scalar, footprint?: Scalar) {
  const wave = sin(p.yx.mul(vec2(2.7, 3.8)).add(seconds.mul(0.75)))
  const swell = sin(p.mul(1.7).sub(seconds.mul(0.53)))
  const warped = p.add(wave.mul(0.115)).add(swell.mul(0.095))
  const [wide, fine] = CAUSTIC_SCALE
  const a = filaments(warped.mul(wide), seconds.mul(0.84), footprint?.mul(wide * 1.4))
  const b = filaments(
    warped.yx.mul(vec2(-fine, 1.52)).add(4.71),
    seconds.mul(-0.63),
    footprint?.mul(fine * 1.4),
  )
  return { a, b, wave, swell, light: a.add(b.mul(0.58)).add(a.mul(b).mul(1.6)) }
}

/** The mean of {@link causticLight} over the plane: what the surface spreads when it focuses nothing. */
export const CAUSTIC_MEAN = 0.21

/**
 * Sunlight the moving surface focuses at world XZ, per channel: 0 between the filaments, over 1 on
 * them. `footprint` is a pixel's size in metres, for a caller that cannot take screen derivatives.
 */
export function causticLight(p: UV, seconds: Scalar, footprint?: Scalar): RGB {
  return causticLayers(p, seconds, footprint).light
}

/** Scene-linear floor irradiance and optional single-surface water composite.
 * Pass nonnegative depth in metres. No depth buffer or reflection sampler is required. */
export function waterCaustics(floorColor: RGB, depth: Scalar, options: WaterCausticsOptions = {}) {
  const { world = positionWorld, seconds = time, strength = 1, surface } = options
  return Fn(() => {
    const h = depth.max(0)
    const { a, b, wave, swell, light } = causticLayers(world.xz, seconds)
    const focus = smoothstep(0, 0.24, h)
      .mul(exp(h.mul(-0.48)))
      .mul(strength)
    const lit = floorColor.mul(light.mul(focus).add(1))
    // Turquoise in the shallows, cobalt once the bed is gone.
    const body = mix(vec3(0.008, 0.19, 0.24), vec3(0.004, 0.07, 0.19), smoothstep(1.5, 12, h))
    const water = mix(body, lit, waterTransmittance(h))
    if (!surface) return water

    const eye = (surface.eye ?? cameraPosition).sub(world)
    const n = surface.normal ?? vec3(0, 1, 0)
    const cosine = dot(eye.div(length(eye).max(1e-8)), n).clamp(0, 1)
    const fresnel = pow(cosine.oneMinus(), 5).mul(0.98).add(0.02)
    const reflected = mix(water, surface.reflection, fresnel)
    const edge = surface.edgeDistance ?? h
    const width = wave.x.add(swell.y).mul(0.024).add(0.095)
    const foam = smoothstep(0, width, edge)
      .oneMinus()
      .mul(a.y.add(b.y).mul(0.35).add(0.28))
      .clamp(0, 1)
    return mix(reflected, vec3(0.88, 0.97, 1), foam)
  })()
}

// Heading, wavelength in metres and slope of each wave train. The short ones carry most of the
// slope, as wind ripples do, and are the first to blur with distance.
const WAVES = [
  [0.35, 4.3, 0.045],
  [1.62, 2.6, 0.045],
  [-0.74, 1.57, 0.05],
  [2.58, 0.93, 0.045],
  [0.98, 0.58, 0.04],
  [-1.9, 0.33, 0.035],
] as const

/** Normal of the wind-rippled surface, facing up. `footprint` (metres per pixel) blurs what it cannot show. */
export function waveNormal(p: UV, seconds: Scalar, footprint: Scalar = float(0)): RGB {
  let slope: UV = vec2(0)
  // Crests that bend and break off: straight ones cross into a lattice.
  const bend = sin(p.yx.mul(vec2(0.83, 0.71)).add(seconds.mul(vec2(0.31, -0.26))))
  const bent = p.add(bend.mul(0.55)).add(sin(p.yx.mul(vec2(-2.3, 2.9)).add(bend.yx)).mul(0.13))
  for (const [heading, wavelength, steepness] of WAVES) {
    const k = (2 * Math.PI) / wavelength
    const along = [Math.cos(heading), Math.sin(heading)] as const
    const blur = footprint.mul(k * 0.6)
    const height = dot(bent, vec2(along[0] * k, along[1] * k)).add(
      // Deep-water dispersion: long waves outrun short ones.
      seconds.mul(Math.sqrt(9.81 * k) * 0.6),
    )
    slope = slope.add(
      vec2(...along).mul(
        cos(height)
          .mul(steepness)
          .mul(exp(blur.mul(blur).negate())),
      ),
    )
  }
  return vec3(slope.x.negate(), 1, slope.y.negate()).normalize()
}

/**
 * The surface from below, for an upward ray `direction`: where the ray leaves the water, and the
 * share turned back into it. Inside 48.6 degrees of the normal the whole sky squeezes into a disc;
 * past that nothing gets out and the share is 1.
 */
export function snellWindow(direction: RGB, normal: RGB): { sky: RGB; reflected: Scalar } {
  // Never 0, where the shares below are 0 / 0: a ripple turned past the ray mirrors all the same.
  const inside = dot(direction, normal).clamp(1e-3, 1)
  const outside = sqrt(
    max(
      0,
      float(1).sub(
        inside
          .mul(inside)
          .oneMinus()
          .mul(WATER_IOR ** 2),
      ),
    ),
  )
  const sky = direction
    .mul(WATER_IOR)
    .add(normal.mul(outside.sub(inside.mul(WATER_IOR))))
    .normalize()
  const s = inside.mul(WATER_IOR).sub(outside).div(inside.mul(WATER_IOR).add(outside).max(1e-4))
  const p = inside.sub(outside.mul(WATER_IOR)).div(inside.add(outside.mul(WATER_IOR)).max(1e-4))
  return { sky, reflected: s.mul(s).add(p.mul(p)).mul(0.5) }
}

/** The mean of {@link ridgeLight}, so that the shafts only move light about. */
const SHAFT_MEAN = 0.3

/**
 * The folds of the surface over world XZ that focus the sun into shafts, broad ones and fine ones:
 * a shaft stands where `xy` crosses 0, and it is weakest at 1 and -1. `z` is how strong they are.
 */
export function shaftFolds(entry: UV, seconds: Scalar): RGB {
  const folds = (p: UV, t: Scalar) => {
    const a = sin(p.x.mul(1.15).add(sin(p.y.mul(0.8).add(t.mul(0.42))).mul(1.1)))
    const b = sin(
      p.y
        .mul(1.4)
        .add(sin(p.x.sub(t.mul(0.35))).mul(1.2))
        .add(0.7),
    )
    return a.add(b).mul(0.5)
  }
  const fine = vec2(dot(entry, vec2(1.9, 1.7)), dot(entry, vec2(-1.7, 1.9)))
  const broad = sin(entry.x.mul(0.43).add(entry.y.mul(0.31)).add(seconds.mul(0.17)))
  return vec3(folds(entry, seconds), folds(fine, seconds.mul(1.6)), broad.mul(0.45).add(1))
}

/** Light of a fold: a ridge along its crossing. */
const ridgeLight = (fold: UV) => {
  const ridge = abs(fold).oneMinus()
  return ridge.mul(ridge).mul(ridge)
}

/**
 * The light of the shafts a sight line crosses between two places, 1 on average. It is the exact mean
 * over folds that change evenly from one to the other, so a march needs no noise to hide its steps.
 */
export function shaftsBetween(from: RGB, to: RGB): Scalar {
  const change = to.xy.sub(from.xy)
  const sum = (fold: UV) => {
    const rest = abs(fold).oneMinus()
    const square = rest.mul(rest)
    const area = square.mul(square).oneMinus().mul(0.25)
    return vec2(select(fold.x.lessThan(0), -1, 1), select(fold.y.lessThan(0), -1, 1)).mul(area)
  }
  const mean = sum(to.xy).sub(sum(from.xy)).div(change)
  const still = ridgeLight(from.xy.add(to.xy).mul(0.5))
  const wide = select(abs(change.x).lessThan(0.004), still.x, mean.x)
  const fine = select(abs(change.y).lessThan(0.004), still.y, mean.y)
  return wide
    .mul(0.6)
    .add(fine.mul(0.4))
    .mul(from.z.add(to.z))
    .mul(0.5 / SHAFT_MEAN)
}

/** How strongly the surface focuses the sun into the shaft that enters it at world XZ: 1 on average. */
export function shaftLight(entry: UV, seconds: Scalar): Scalar {
  const folds = shaftFolds(entry, seconds)
  return shaftsBetween(folds, folds)
}

/**
 * Henyey-Greenstein for water, over an even haze: bright toward the sun. `cosine` is that of the
 * sight line with the way the sunlight travels, -1 looking straight into it.
 */
export function forwardScatter(cosine: Scalar): Scalar {
  const g = 0.65
  const spread = cosine.mul(2 * g).add(1 + g * g)
  return float(1 - g * g)
    .div(spread.mul(sqrt(spread)))
    .mul(0.35)
    .add(0.6)
    .min(2.6)
}

/** Motes drifting a few metres off the lens, lit by the shaft they are in. */
export function motes(eye: RGB, direction: RGB, reach: Scalar, seconds: Scalar): Scalar {
  let light: Scalar = float(0)
  for (const [distance, size, radius] of [
    [0.8, 0.17, 0.0016],
    [1.9, 0.31, 0.0032],
    [3.7, 0.52, 0.0058],
  ] as const) {
    const drift = vec3(sin(seconds.mul(0.13)), seconds.mul(-0.05), sin(seconds.mul(0.09)))
    const cell = floor(eye.add(direction.mul(distance)).add(drift).div(size))
    const seed = dot(cell, vec3(12.9898, 78.233, 37.719))
    const place = fract(sin(vec3(seed, seed.add(1.7), seed.add(4.1))).mul(43758.5453))
    const offset = cell.add(place.mul(0.7).add(0.15)).mul(size).sub(drift).sub(eye)
    const along = dot(offset, direction)
    const miss = offset.sub(direction.mul(along)).length()
    const glint = smoothstep(0, radius, miss).oneMinus().mul(place.x)
    light = light.add(glint.mul(select(along.lessThan(reach), 1, 0)))
  }
  return light
}

/** What the dive reads of the Ultra signed-distance volume (`createSdfVolume`), which stays its owner. */
export type UnderwaterSdf = {
  ready: { value: number }
  centre1: { value: Vector3 }
  cache1: { value: Texture | null }
}
let sdf: UnderwaterSdf | null = null
// Three declares a sampler for a filterable texture even where it is only loaded from. So the field
// starts as a nearest one, and the volume's own takes its place at each draw.
const NO_FIELD = new Data3DTexture(new Uint8Array(4), 1, 1, 1)
NO_FIELD.needsUpdate = true
const field = {
  ready: uniform(0)
    .setGroup(renderGroup)
    .onRenderUpdate(() => sdf?.ready.value ?? 0),
  centre: uniform(new Vector3())
    .setGroup(renderGroup)
    .onRenderUpdate((_, self) => {
      if (sdf) self.value.copy(sdf.centre1.value)
    }),
}

/** Lets pipelines built from now on shade the water with solid matter; `null` lets go of it. */
export function bindUnderwaterSdf(source: UnderwaterSdf | null): void {
  sdf = source
  field.ready.value = source?.ready.value ?? 0
  if (source) field.centre.value.copy(source.centre1.value)
}

/** Whether a pipeline built now can ask {@link solidDistance}. */
export const hasUnderwaterSdf = () => sdf !== null

/**
 * Metres to the nearest solid from the far cascade, by texel load; far away outside it. It blends the
 * four corners of the tetrahedron the point is in: as smooth as trilinear, for half the loads.
 */
export function solidDistance(point: RGB): Scalar {
  const cells = vec3(...GRID_FAR)
  const place = point.sub(field.centre).div(CELL_FAR).add(cells.mul(0.5)).sub(0.5).toVar()
  const low = floor(place).toVar()
  const { x, y, z } = place.sub(low).toVar()
  const before = (a: Scalar, b: Scalar) => select(a.greaterThanEqual(b), 1, 0)
  const order = vec3(before(x, y), before(y, z), before(z, x)).toVar()
  const other = order.oneMinus().zxy
  const most = max(x, max(y, z))
  const least = min(x, min(y, z))
  const middle = x.add(y).add(z).sub(most).sub(least)
  const corner = (step: RGB) =>
    texture3DLoad(NO_FIELD, ivec3(low.add(step).clamp(vec3(0), cells.sub(1)))).onRenderUpdate(
      () => sdf?.cache1.value ?? NO_FIELD,
    ).a
  const distance = corner(vec3(0))
    .mul(most.oneMinus())
    .add(corner(min(order, other)).mul(most.sub(middle)))
    .add(corner(max(order, other)).mul(middle.sub(least)))
    .add(corner(vec3(1)).mul(least))
  const inside = low
    .greaterThanEqual(vec3(0))
    .all()
    .and(low.lessThan(cells.sub(1)).all())
  return select(inside.and(field.ready.greaterThan(0.5)), distance, 99)
}

/**
 * Share of the sun that reaches a point past piers, walls and decks: a few `steps`, in metres, up its
 * refracted path, asking for more room the further off. An item's box can hold the very pool the eye
 * is in, so `trusted` is 0 when the eye itself is in solid.
 */
export function sunReaching(point: RGB, sunward: RGB, trusted: Scalar, steps = [1, 3, 7]): Scalar {
  if (!sdf) return float(1)
  let open: Scalar = float(1)
  for (const metres of steps)
    open = open.mul(
      smoothstep(-0.1, 0.25 + metres * 0.2, solidDistance(point.sub(sunward.mul(metres)))),
    )
  return mix(1, open, trusted)
}
