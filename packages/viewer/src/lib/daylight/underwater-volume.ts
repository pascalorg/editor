import { type Camera, Color, MathUtils, Matrix4, type Mesh, type Object3D, Vector3 } from 'three'
import {
  cross,
  dFdx,
  dFdy,
  dot,
  exp,
  Fn,
  float,
  If,
  Loop,
  max,
  min,
  mix,
  property,
  screenSize,
  screenUV,
  select,
  smoothstep,
  time,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node, UniformNode } from 'three/webgpu'
import type { DaylightAtmosphereSource } from './look'
import { getActiveDaylightAtmosphere } from './runtime'
import {
  CAUSTIC_MEAN,
  causticLight,
  DEPTH_EXTINCTION,
  forwardScatter,
  hasUnderwaterSdf,
  motes,
  shaftFolds,
  shaftLight,
  shaftsBetween,
  snellWindow,
  solidDistance,
  sunReaching,
  VIEW_EXTINCTION,
  WATER_IOR,
  waterTint,
  waveNormal,
} from './water-caustics'

type Scalar = Node<'float'>
type RGB = Node<'vec3'>

// ── Where the water is ───────────────────────────────────────────────────────────────────────

/** Metres the eye goes past the surface before it is in, or out: a camera resting on it is neither. */
const SURFACE_BAND = 0.02

/** A drawn sheet of water: what is under it, and above its bed, is under water. */
export class WaterBody {
  surfaceY = Number.NEGATIVE_INFINITY
  /** x, z and depth of each corner, three corners a triangle, in world metres. */
  private corners = new Float32Array(0)
  private lastHit = 0
  private geometry: unknown = null
  private readonly placed = new Matrix4()

  /** `open` water has no basin of its own: its bed is the ground, and a dry room can stand in it. */
  constructor(
    readonly mesh: Mesh,
    readonly open: boolean,
    readonly bedY: (surfaceY: number) => number = () => Number.NEGATIVE_INFINITY,
  ) {
    this.follow()
  }

  /** Takes the sheet as it stands now, if it changed shape or place. */
  follow(): void {
    const { geometry, matrixWorld } = this.mesh
    this.mesh.updateWorldMatrix(true, false)
    if (this.geometry === geometry && this.placed.equals(matrixWorld)) return
    this.geometry = geometry
    this.placed.copy(matrixWorld)
    const position = geometry.getAttribute('position')
    const depth = geometry.getAttribute('waterDepth')
    const index = geometry.getIndex()
    const count = index?.count ?? position?.count ?? 0
    const corners: number[] = []
    const point = new Vector3()
    this.surfaceY = Number.NEGATIVE_INFINITY
    for (let first = 0; first + 2 < count; first += 3) {
      for (let corner = first; corner < first + 3; corner++) {
        const vertex = index ? index.getX(corner) : corner
        point.fromBufferAttribute(position!, vertex).applyMatrix4(matrixWorld)
        this.surfaceY = Math.max(this.surfaceY, point.y)
        corners.push(point.x, point.z, depth ? depth.getX(vertex) : 1)
      }
    }
    this.corners = new Float32Array(corners)
  }

  /** Whether this sheet is shown and has water at this world XZ. */
  covers(x: number, z: number): boolean {
    for (let at: Object3D | null = this.mesh; at; at = at.parent) if (!at.visible) return false
    if (this.wetIn(this.lastHit, x, z)) return true
    for (let at = 0; at < this.corners.length; at += 9) {
      this.lastHit = at
      if (this.wetIn(at, x, z)) return true
    }
    return false
  }

  private wetIn(at: number, x: number, z: number): boolean {
    const c = this.corners
    if (at + 8 >= c.length) return false
    const ax = c[at]!
    const az = c[at + 1]!
    const ux = c[at + 3]! - ax
    const uz = c[at + 4]! - az
    const vx = c[at + 6]! - ax
    const vz = c[at + 7]! - az
    // 0 on the side of a volume, which then compares false below: it covers nothing.
    const area = ux * vz - vx * uz
    const u = ((x - ax) * vz - vx * (z - az)) / area
    const v = (ux * (z - az) - (x - ax) * uz) / area
    if (u < 0 || v < 0 || u + v > 1) return false
    return c[at + 2]! * (1 - u - v) + c[at + 5]! * u + c[at + 8]! * v > 0.02
  }
}

const bodies = new Set<WaterBody>()

export function registerWaterBody(body: WaterBody): () => void {
  bodies.add(body)
  return () => void bodies.delete(body)
}

/**
 * The surface over the eye, or `null` out of the water. A basin wins over the sea and over the room
 * around it (an indoor pool). In open water the eye must be above `groundY`, and not in a dry room.
 */
export function waterSurfaceOver(
  eye: { x: number; y: number; z: number },
  groundY: number,
  inDryRoom: () => boolean,
): number | null {
  const band = progress > 0 ? SURFACE_BAND : -SURFACE_BAND
  let open: number | null = null
  for (const body of bodies) {
    const { surfaceY } = body
    if (eye.y >= surfaceY + band || (body.open ? open !== null : false)) continue
    if (eye.y <= (body.open ? groundY : body.bedY(surfaceY)) || !body.covers(eye.x, eye.z)) continue
    if (!body.open) return surfaceY
    if (!inDryRoom()) open = surfaceY
  }
  return open
}

// ── How far in the eye is, and the light down there ─────────────────────────────────────────

/** Seconds for the water to close over the lens, or run off it. */
export const SUBMERGE_SECONDS = 0.35

const under = {
  factor: uniform(0),
  surfaceY: uniform(0),
  /** The colour water gives back: turquoise over a shallow bed, sapphire in the deep. */
  tint: uniform(waterTint(0, new Color())),
  /** Irradiance over pi just under the surface, on the level. */
  sun: uniform(new Color(1, 1, 1)),
  sky: uniform(new Color(0.4, 0.5, 0.6)),
  /** Which way sunlight travels once refracted: always down. */
  sunward: uniform(new Vector3(0, -1, 0)),
  rays: uniform(0),
  /** 1 by day: how much of the scene's light came down through the water, and fades with depth. */
  day: uniform(1),
  unproject: uniform(new Matrix4()),
  cameraWorld: uniform(new Matrix4()),
}
let progress = 0
let eased = 0
let held = false
const now = { factor: 0, submerged: false, surfaceY: 0, depth: 0, tint: under.tint.value }

/** The dive as the shown frame wears it: `factor` 0 is dry. Read it, do not keep it. */
export function underwaterNow(): Readonly<typeof now> {
  return now
}

/** How far under water the frame is, as shaders read it: 0 while a capture holds it off. */
export function underwaterFactorNode(): UniformNode<'float', number> {
  return under.factor as UniformNode<'float', number>
}

export function holdUnderwater(hold: boolean): void {
  held = hold
  now.factor = held ? 0 : eased
  under.factor.value = now.factor
}

/** Moves the dive one frame on. `surfaceY` is {@link waterSurfaceOver}'s; `seconds` 0 is instant. */
export function driveUnderwater(
  surfaceY: number | null,
  eyeY: number,
  dt: number,
  seconds = SUBMERGE_SECONDS,
): boolean {
  now.submerged = surfaceY !== null
  const target = now.submerged ? 1 : 0
  const step = seconds > 0 ? dt / seconds : 1
  progress = target ? Math.min(1, progress + step) : Math.max(0, progress - step)
  eased = progress * progress * (3 - 2 * progress)
  if (surfaceY !== null) now.surfaceY = surfaceY
  now.depth = progress > 0 ? Math.max(0, now.surfaceY - eyeY) : 0
  under.surfaceY.value = now.surfaceY
  waterTint(now.depth, now.tint)
  holdUnderwater(held)
  return progress !== target
}

/** 0 at night and at the horizon, where the key is the moon or skims off the surface; 1 by mid-morning. */
export function godRayGain(elevation: number, sunIntensity: number): number {
  return MathUtils.smoothstep(elevation, 0, 14) * MathUtils.smoothstep(sunIntensity, 0, 0.9)
}

/** Points the dive at this frame's camera and daylight. */
export function lightUnderwater(
  camera: Camera,
  atmosphere: Partial<DaylightAtmosphereSource> | null,
): void {
  under.unproject.value = camera.projectionMatrixInverse
  under.cameraWorld.value = camera.matrixWorld
  if (!atmosphere?.sunDirection || !atmosphere.sunColor || !atmosphere.skyColor) return
  const { sunDirection, sunColor, skyColor, sunIntensity = 0 } = atmosphere
  const height = Math.max(0, sunDirection.y)
  const elevation = atmosphere.elevation ?? MathUtils.radToDeg(Math.asin(Math.min(1, height)))
  const x = -sunDirection.x / WATER_IOR
  const z = -sunDirection.z / WATER_IOR
  ;(under.sunward.value as Vector3).set(x, -Math.sqrt(Math.max(0.2, 1 - x * x - z * z)), z)
  ;(under.sun.value as Color).copy(sunColor).multiplyScalar((sunIntensity * height) / Math.PI)
  ;(under.sky.value as Color).copy(skyColor)
  under.rays.value = godRayGain(elevation, sunIntensity)
  under.day.value = MathUtils.smoothstep(elevation, -8, 4)
}

// ── The look (TSL, no sampler) ───────────────────────────────────────────────────────────────

const VIEW = vec3(...VIEW_EXTINCTION)
const FADE = vec3(...DEPTH_EXTINCTION)
// The typings keep `color` uniforms out of vector arithmetic; the shader has one vec3 for both.
const TINT = under.tint as unknown as RGB
const SUN = under.sun as unknown as RGB
const SKY = under.sky as unknown as RGB
const SUNWARD = under.sunward as unknown as RGB
const RAY_STEPS = 8
const RAY_LENGTH = 20

/** The slate dark mode in the same pixel, which the water replaces as the eye goes in. */
export type DryLook = { weight: Scalar; colour: (dirY: Scalar) => RGB }

/**
 * The composite only knows `mix(scene, backdrop, weight)`, and water needs `scene * keep + light`:
 * the weight is `1 - keep`, and this carries `light / weight` to {@link underwaterBackdrop}.
 */
const handed = property('vec4')

function handOver(direction: RGB, dry: DryLook, water: { keep: RGB; light: RGB }): RGB {
  const slate = dry.colour(direction.y).mul(dry.weight)
  const weight = mix(vec3(dry.weight), water.keep.oneMinus(), under.factor).toVar()
  const sign = (w: Scalar) => select(w.lessThan(0), -1, 1)
  const safe = vec3(sign(weight.x), sign(weight.y), sign(weight.z)).mul(weight.abs().max(1 / 512))
  handed.assign(vec4(mix(slate, water.light, under.factor).div(safe), 1))
  return safe
}

/** The colour the composite mixes toward: `dry` until the eye is in water. */
export function underwaterBackdrop(dry: RGB): RGB {
  // One plain expression: it has to read `handed` where the mix does, after the weight is built.
  return mix(dry, handed.rgb, select(under.factor.greaterThan(0), 1, 0))
}

/**
 * The surface at world XZ, seen from below along `direction`: the sky squeezed into Snell's window,
 * and the water under it that the rest of the surface mirrors, `reflected` between the two.
 */
export function surfaceFromBelow(at: Node<'vec2'>, direction: RGB, footprint: Scalar) {
  const { sky, reflected } = snellWindow(direction, waveNormal(at, time as Scalar, footprint))
  const above = getActiveDaylightAtmosphere()?.skyRadiance?.(vec3(sky.x, sky.y.max(0.01), sky.z))
  const below = TINT.mul(SUN.add(SKY)).mul(VIEW.div(VIEW.add(FADE.mul(direction.y))))
  // Radiance grows by n² on its way into the denser medium: the sky is squeezed, not dimmed.
  return { above: ((above ?? SKY) as RGB).mul(WATER_IOR ** 2), below, reflected }
}

/**
 * Water along a sight line: `keep` scales what stands at its end, `light` is what the water adds.
 * `end` is the point the pixel shows; without it the pixel is open sky, or water without end.
 */
function sightThroughWater(
  eye: RGB,
  direction: RGB,
  travel: Scalar,
  end?: { at: RGB; normal: RGB },
) {
  const seconds = time as Scalar
  const solids = hasUnderwaterSdf()
  const depth = max(under.surfaceY.sub(eye.y), 0).toVar()
  const climb = direction.y
  const toSurface = select(climb.greaterThan(1e-3), depth.div(climb.max(1e-3)), 1e5).toVar()
  // With the eye already out, the last of the water is a film running off the lens.
  const submerged = depth.greaterThan(0)
  const reach = min(travel, select(submerged, toSurface, 0.8)).toVar()
  const keep = exp(VIEW.mul(reach.negate())).toVar()
  const lost = VIEW.sub(FADE.mul(climb))
  const light = TINT.mul(SUN.add(SKY))
    .mul(exp(FADE.mul(depth.negate())))
    .mul(VIEW.div(lost))
    .mul(exp(lost.mul(reach.negate())).oneMinus())
    .toVar()
  const pixel = under.unproject.mul(vec4(0, 2, 0, 0)).y.div(screenSize.y)
  const trusted = solids ? smoothstep(0, 0.2, solidDistance(eye)).toVar() : float(1)

  If(submerged.and(under.rays.greaterThan(0)), () => {
    const span = min(reach, RAY_LENGTH)
    const cosine = dot(direction, SUNWARD).toVar()
    const phase = forwardScatter(cosine).toVar()
    const across = cosine.mul(cosine).oneMinus()
    // Straight up the sunlight a sight line stays in one shaft, which the glare there hides.
    const apart = smoothstep(0, 0.3, across).toVar()
    // Steps lengthen with distance, where the water hides them anyway.
    const reached = (share: Scalar) => {
      const s = span.mul(share.mul(share)).toVar()
      const at = eye.add(direction.mul(s)).toVar()
      const down = max(under.surfaceY.sub(at.y), 0).toVar()
      const arrives = exp(VIEW.mul(s).add(FADE.mul(down)).negate()).toVar()
      const folds = shaftFolds(at.xz.add(SUNWARD.xz.mul(down.div(SUNWARD.y))), seconds).toVar()
      return { s, at, down, arrives, folds }
    }
    const solidAt = (at: RGB) =>
      solids
        ? vec2(sunReaching(at, SUNWARD, trusted, [1.5, 5]), smoothstep(0, 1.6, solidDistance(at)))
        : vec2(1)
    const last = reached(float(0))
    const lastSolid = vec2(1).toVar()
    const shafts = vec3(0).toVar()
    const shade = vec3(0).toVar()
    // Solid matter is asked for once every two steps, and is even between.
    Loop(RAY_STEPS / 2, ({ i }) => {
      const steps = [1, 2].map((part) => reached(float(i).mul(2).add(part).div(RAY_STEPS)))
      const solid = solidAt(steps[1]!.at).toVar()
      If(i.equal(0), () => void lastSolid.assign(solid))
      steps.forEach((next, half) => {
        const stride = next.s.sub(last.s).toVar()
        const arrives = last.arrives.add(next.arrives).mul(stride.mul(0.5)).toVar()
        const open = mix(lastSolid, solid, half * 0.5 + 0.25).toVar()
        // A stride across more than a few shafts sees their average.
        const blur = next.down.mul(0.03).add(stride.mul(stride).mul(across).mul(0.06))
        const crisp = exp(blur.negate()).mul(apart).mul(1.8)
        const focus = shaftsBetween(last.folds, next.folds).sub(1).mul(crisp).add(1).max(0)
        shafts.addAssign(arrives.mul(focus.mul(phase).mul(open.x).sub(1)))
        if (solids) shade.addAssign(arrives.mul(open.y.sub(1)))
        last.s.assign(next.s)
        last.arrives.assign(next.arrives)
        last.folds.assign(next.folds)
      })
      lastSolid.assign(solid)
    })
    const lit = TINT.mul(VIEW).mul(under.rays)
    light.addAssign(lit.mul(SUN).mul(shafts))
    if (solids) light.addAssign(lit.mul(SKY).mul(shade).mul(trusted.mul(0.6)))
    const glint = motes(eye, direction, reach, seconds).mul(shaftLight(eye.xz, seconds))
    const arriving = SUN.mul(exp(FADE.mul(depth.negate()))).mul(under.rays)
    light.addAssign(arriving.mul(glint).mul(phase).mul(0.09))
  })

  If(submerged.and(toSurface.lessThan(travel.mul(1.015).add(0.06))), () => {
    const spread = toSurface.mul(pixel).div(climb.max(0.02))
    const over = eye.add(direction.mul(toSurface)).xz
    const { above, below, reflected } = surfaceFromBelow(over, direction, spread)
    // Up to the sheet itself, or with nothing drawn past it, the window is the sky's.
    const open = end ? travel.lessThan(toSurface.mul(1.015).add(0.06)) : float(1).greaterThan(0)
    const window = vec3(0).toVar()
    If(open.and(reflected.lessThan(1)), () => void window.assign(above))
    light.addAssign(keep.mul(mix(window, below, reflected)))
    keep.mulAssign(select(open, 0, reflected.oneMinus()))
  }).Else(() => {
    if (!end) return
    const down = max(under.surfaceY.sub(end.at.y), 0).toVar()
    // The scene is lit as if the water were air. Lamps down there keep their light at night.
    keep.mulAssign(mix(vec3(1), exp(FADE.mul(down.negate())), under.day))
    if (solids) {
      const cavity = smoothstep(-0.2, 0.7, solidDistance(end.at.add(end.normal.mul(0.75))))
      keep.mulAssign(mix(1, cavity.mul(0.4).add(0.6), trusted))
    }
    const facing = dot(end.normal, SUNWARD).negate().clamp(0, 1)
    If(submerged.and(facing.mul(under.rays).greaterThan(0)), () => {
      const entry = end.at.xz.add(SUNWARD.xz.mul(down.div(SUNWARD.y)))
      const grazing = dot(end.normal, direction).abs().max(0.12)
      const caustic = causticLight(entry, seconds, travel.mul(pixel).div(grazing))
      const focus = smoothstep(0, 0.3, down)
        .mul(exp(down.mul(-0.09)))
        .mul(exp(travel.mul(-0.035)))
        .mul(facing.mul(under.rays))
        .mul(sunReaching(end.at.add(end.normal.mul(0.3)), SUNWARD, trusted))
      keep.mulAssign(caustic.sub(CAUSTIC_MEAN).mul(focus).add(1))
    })
  })
  return { keep, light }
}

const eyeNode = () => under.cameraWorld.mul(vec4(0, 0, 0, 1)).xyz

/** Weight of {@link underwaterBackdrop} over drawn geometry; `dry` is the slate's own. */
export function underwaterOverScene(worldPosition: RGB, dry: DryLook): RGB {
  return Fn(() => {
    // Derivatives come before any per-pixel branch.
    const at = worldPosition.toVar()
    const eye = eyeNode().toVar()
    const sight = at.sub(eye).toVar()
    const travel = sight.length().max(1e-3).toVar()
    const direction = sight.div(travel).toVar()
    const face = cross(dFdx(at), dFdy(at))
    const normal = face.div(face.length().max(1e-9)).toVar()
    normal.mulAssign(select(dot(normal, direction).greaterThan(0), -1, 1))
    return handOver(direction, dry, sightThroughWater(eye, direction, travel, { at, normal }))
  })() as RGB
}

/** The same over the sky, whose pixels hold no depth. */
export function underwaterOverSky(dry: DryLook): RGB {
  return Fn(() => {
    const ndc = vec2(screenUV.x, screenUV.y.oneMinus()).mul(2).sub(1)
    const ray = under.unproject.mul(vec4(ndc, 1, 1)).xyz
    const direction = under.cameraWorld.mul(vec4(ray, 0)).xyz.normalize().toVar()
    return handOver(direction, dry, sightThroughWater(eyeNode().toVar(), direction, float(1e5)))
  })() as RGB
}

/** The screen's edges darkening with depth, on top of `dry`. */
export function underwaterVignette(uv: Node<'vec2'>, dry: Scalar): Scalar {
  const depth = under.surfaceY.sub(eyeNode().y)
  const edge = smoothstep(0.5, 1.5, uv.sub(0.5).length().mul(2))
  return mix(dry, edge.mul(smoothstep(0, 14, depth).mul(0.22).add(0.1)), under.factor)
}
