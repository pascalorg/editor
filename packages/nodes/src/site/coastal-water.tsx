import type { SiteNode, TerrainField } from '@pascal-app/core'
import {
  backdropColors,
  backdropGradient,
  CAUSTIC_MEAN,
  causticLight,
  horizonAerialFade,
  paneTintNode,
  type SceneAtmosphereSource,
  surfaceFromBelow,
  underwaterFactorNode,
  useSceneAtmosphere,
  useViewer,
  waterOverBed,
  windowGainNode,
} from '@pascal-app/viewer'
import { useEffect, useMemo } from 'react'
import { type BufferGeometry, DataTexture, DoubleSide, LinearFilter, RedFormat } from 'three'
import {
  cameraPosition,
  cameraViewMatrix,
  color,
  cos,
  Fn,
  float,
  frontFacing,
  fwidth,
  hash,
  If,
  ivec2,
  mix,
  output,
  positionWorld,
  reference,
  select,
  sin,
  smoothstep,
  texture,
  time,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { MeshLambertNodeMaterial, MeshPhysicalNodeMaterial } from 'three/webgpu'
import { bakeCoastalDepth, INNER_FRACTION } from './coastal-depth'
import { noopRaycast } from './ground-veil'
import { insideLotNode } from './lot-mask'
import { paintSolidWater } from './solid-water'
import { type ResolvedWaterShore, resolveWaterShore } from './terrain-surround'

/** Wavelength (m), wind-relative bearing (rad), fundamental slope and Stokes
 * skew. A broad crossing swell gives way to shorter wind-aligned chop. */
const WAVE_TRAINS = [
  [68, 0.28, 0.026, 0.19],
  [42.7, -0.91, 0.029, 0.23],
  [29.3, 1.36, 0.025, 0.27],
  [18.1, -0.23, 0.032, 0.21],
  [12.4, 0.91, 0.036, 0.32],
  [8.2, -1.32, 0.03, 0.25],
  [5.36, 0.06, 0.038, 0.34],
  [3.47, 1.73, 0.036, 0.32],
  [2.09, -0.56, 0.041, 0.35],
  [1.23, 0.68, 0.038, 0.38],
  [0.75, -1.06, 0.034, 0.3],
  [0.43, 0.42, 0.033, 0.28],
  [0.236, 1.22, 0.027, 0.25],
  [0.107, -0.35, 0.022, 0.17],
  [0.05, 0.83, 0.016, 0.12],
] as const

// Interpolate two slope components from four shared lattice hashes. The
// integer seed stays exact for negative coordinates on both shader backends.
function rippleNoise(q: Node<'vec2'>) {
  const cell = ivec2(q.floor())
  const seed = cell.x.toUint().add(cell.y.toUint().mul(65537))
  const f = q.fract()
  const corner = (x: number, y: number) => {
    const random = hash(seed.add(x + y * 65537))
    const gradient = vec2(random, random.mul(256).fract()).sub(0.5)
    const v = f.sub(vec2(x, y))
    return vec2(gradient.dot(v), gradient.dot(vec2(v.y, v.x.negate())))
  }
  const w = f
    .mul(f)
    .mul(f)
    .mul(f.mul(f.mul(6).sub(15)).add(10))
  const a = mix(corner(0, 0), corner(1, 0), w.x)
  const b = mix(corner(0, 1), corner(1, 1), w.x)
  return mix(a, b, w.y).mul(1.95)
}

/** Normal-only waves keep the waterline and all authored flood masks stationary. */
export function buildCoastalWaveNodes(
  p: Node<'vec2'> = positionWorld.xz,
  ray: Node<'vec3'> = positionWorld.sub(cameraPosition),
  waveTime: Node<'float'> = time,
  wavelengthScale = 1,
  detail = true,
) {
  const scale = Math.max(0.01, wavelengthScale)
  const distance = ray.length().toVar()
  // Bound the phase advance on BOTH pixel axes before any per-band early outs.
  const footprint = fwidth(p).length().max(distance.mul(0.00032)).toVar()
  const fade = smoothstep(0.55, 6, footprint).oneMinus().toVar()
  let slope: Node<'vec2'> = vec2(0)
  let elevation: Node<'float'> = float(0)
  let variance: Node<'float'> = float(0)
  for (const [wavelength, angle, peak, skew] of WAVE_TRAINS) {
    const power = peak * peak * 0.5 * (1 + skew * skew)
    if (!detail && wavelength < 2) {
      variance = variance.add(power)
      continue
    }
    const lambda = wavelength * scale
    const k = (2 * Math.PI) / lambda
    const omega = Math.sqrt(9.81 * k + 0.000073 * k ** 3)
    const resolved = smoothstep(lambda * 0.065, lambda * 0.19, footprint)
      .oneMinus()
      .mul(fade)
      .toVar()
    const sample = Fn(([weight]: [Node<'float'>]) => {
      const out = vec3(0).toVar()
      If(weight.greaterThan(0.001), () => {
        const axis = vec2(Math.cos(angle), Math.sin(angle))
        // Each train has an independent oblique modulation, including the
        // spatial derivative of that modulation in its surface gradient.
        const bend = angle * 3.81 + 1.7
        const packet = vec2(Math.cos(bend), Math.sin(bend)).mul(0.34 + 0.13 * Math.sin(angle * 7))
        const cross = p
          .dot(packet)
          .mul(k)
          .add(waveTime.mul(omega * 0.23))
          .add(angle * 31)
        const phase = p
          .dot(axis)
          .mul(k)
          .sub(waveTime.mul(omega))
          .add(angle * 17)
          .add(sin(cross).mul(1.25))
        const gradient = axis.add(packet.mul(cos(cross).mul(1.25)))
        // sin²(p) - 1/2 = -cos(2p)/2. Differentiate the same sharp crest
        // used for scattering and swash, without a second trig evaluation.
        const s = sin(phase)
        const derivative = cos(phase).mul(s.mul(2 * skew).add(1))
        const height = wavelength > 2 ? s.add(s.pow2().sub(0.5).mul(skew)).div(k) : float(0)
        out.assign(vec3(gradient.mul(derivative), height).mul(weight.mul(peak)))
      })
      return out
    })(resolved).toVar()
    slope = slope.add(sample.xy)
    if (wavelength > 2) elevation = elevation.add(sample.z)
    variance = variance.add(resolved.pow2().oneMinus().mul(power))
  }

  // Advect decorrelated slope octaves through the swell. Filter each in
  // world space so opening a detail band never moves the other octaves.
  const near = smoothstep(38, 65, distance).oneMinus()
  for (const [size, speed, amplitude] of [
    [4.18, 1.17, 0.113],
    [1.19, 0.56, 0.122],
    [0.315, 0.3, 0.125],
    [0.11, 0.19, 0.13],
    [0.041, 0.11, 0.115],
  ] as const) {
    const cell = size * scale
    const micro = size < 0.2
    const power = 0.14 * amplitude ** 2
    if (micro && !detail) {
      variance = variance.add(power)
      continue
    }
    const visibility = smoothstep(cell * 0.26, cell * 0.79, footprint).oneMinus()
    const resolved = (micro ? visibility.mul(near) : visibility).mul(fade).toVar()
    const octave = Fn(([weight]: [Node<'float'>]) => {
      const out = vec2(0).toVar()
      If(weight.greaterThan(0.001), () => {
        const x = Math.cos(size * 5) / cell,
          z = Math.sin(size * 5) / cell
        const local = p.sub(vec2(1, 0.4).mul(waveTime.mul(speed)))
        const q = vec2(local.dot(vec2(x, z)), local.dot(vec2(-z, x)))
        out.assign(rippleNoise(q).mul(weight.mul(amplitude * 1.25)))
      })
      return out
    })(resolved)
    slope = slope.add(octave)
    variance = variance.add(resolved.pow2().oneMinus().mul(power))
  }
  const normal = vec3(slope.x.negate(), 1, slope.y.negate()).normalize().toVar()
  // Convert omitted mean-square slope to a GGX width, preserving the
  // minimum width of a fully resolved surface.
  const roughnessNode = variance
    .mul(0.22)
    .add(0.032 ** 2)
    .sqrt()
    .toVar()
  const swell = elevation.toVar()
  return {
    distance,
    footprint,
    normal,
    normalNode: normal.transformDirection(cameraViewMatrix),
    roughnessNode,
    swell,
    crestMask: smoothstep(0.22, 0.6, swell),
  }
}

type CoastalWaves = ReturnType<typeof buildCoastalWaveNodes>

function surfFoam(
  p: Node<'vec2'>,
  depth: Node<'float'>,
  waves: CoastalWaves,
  clock: Node<'float'>,
) {
  const { footprint, swell, crestMask } = waves
  const spread = fwidth(depth).toVar()
  const coverage = smoothstep(0, 0.01, depth)
    .mul(smoothstep(0.55, 1.3, depth).oneMinus())
    .mul(smoothstep(0.13, 0.47, footprint).oneMinus())
    .mul(smoothstep(0.07, 0.24, spread).oneMinus())
  const surf = Fn(([weight]: [Node<'float'>]) => {
    const out = float(0).toVar()
    If(weight.greaterThan(0.001), () => {
      const flow = p.add(vec2(clock.mul(0.17), swell.mul(0.45)))
      const warp = rippleNoise(flow.mul(0.39))
      const drift = warp.x.sub(warp.y)
      const q = flow.add(warp.mul(0.72))
      const clumps = rippleNoise(q.mul(2.37)).x
      const froth = rippleNoise(q.mul(7.5)).x.mul(smoothstep(0.045, 0.112, footprint).oneMinus())
      const spray = rippleNoise(q.mul(16.8)).y.mul(smoothstep(0.02, 0.048, footprint).oneMinus())
      const bubbles = froth.add(spray.mul(0.62))
      const lace = clumps.mul(0.91).add(bubbles.mul(1.05))
      const edge = smoothstep(0.01, 0.07, depth)
        .mul(smoothstep(0.12, 0.35, depth.add(drift.mul(0.12))).oneMinus())
        .mul(smoothstep(-0.49, 0.24, lace))

      // Increasing phase at fixed depth advances the front towards dry land.
      // The short rising face leaves a longer aerated wake on its seaward side.
      const phase = depth
        .mul(1.22)
        .add(clock.mul(0.225))
        .sub(swell.mul(0.46))
        .add(drift.mul(0.23))
        .add(clumps.mul(0.11))
        .fract()
      const front = smoothstep(0.027, 0.18, phase).mul(smoothstep(0.18, 0.62, phase).oneMinus())
      const breaker = smoothstep(0.15, 0.36, depth).mul(
        smoothstep(0.48, 1.28, front.add(lace.mul(1.14)).add(warp.x.mul(0.91))),
      )
      out.assign(edge.mul(0.85).max(breaker.mul(0.45)).mul(weight))
    })
    return out
  })(coverage)

  const tips = smoothstep(0.68, 1, crestMask)
    .mul(smoothstep(2, 4, depth))
    .mul(smoothstep(0.11, 0.49, footprint).oneMinus())
  const whitecaps = Fn(([weight]: [Node<'float'>]) => {
    const out = float(0).toVar()
    If(weight.greaterThan(0.001), () => {
      const gust = rippleNoise(p.mul(0.88).sub(clock.mul(0.53))).x
      out.assign(smoothstep(1.28, 1.68, weight.add(gust)).mul(0.48))
    })
    return out
  })(tips)
  return surf.max(whitecaps).toVar()
}

/** Sunlight the waves focus on the bed this pixel shows, around 0. */
function bedCaustics(
  p: Node<'vec2'>,
  depth: Node<'float'>,
  dir: Node<'vec3'>,
  waves: CoastalWaves,
  clock: Node<'float'>,
  sun: Node<'vec3'>,
) {
  const gate = smoothstep(0.05, 0.33, depth)
    .mul(smoothstep(2.5, 6, depth).oneMinus())
    .mul(smoothstep(0.02, 0.12, waves.footprint).oneMinus())
    .mul(smoothstep(0, 0.32, sun.y))
  return Fn(([weight]: [Node<'float'>]) => {
    const out = vec3(0).toVar()
    If(weight.greaterThan(0.001), () => {
      // The bed is drawn where the straight sight line meets it. Its light entered back up the sun's
      // own refracted path, which the slope of the surface sways.
      const down = sun.negate().refract(waves.normal, 0.75)
      const seen = dir.xz.div(dir.y.negate().max(0.25))
      const entry = p.add(seen.sub(down.xz.div(down.y.negate().max(0.35))).mul(depth))
      out.assign(causticLight(entry, clock, waves.footprint).sub(CAUSTIC_MEAN).mul(weight))
    })
    return out
  })(gate)
}

/**
 * The underside of a sheet of water. It is drawn for an eye in the water, where the surface mirrors:
 * Snell's window is a gap, for the sky and whatever stands over the sea to show through. A dry eye
 * under the sheet is in the ground, or in a basement, and has no sea overhead.
 */
export function waterUnderside() {
  const ray = positionWorld.sub(cameraPosition)
  const distance = ray.length().max(0.001)
  const { below, reflected } = surfaceFromBelow(
    positionWorld.xz,
    ray.div(distance),
    distance.mul(0.001),
  )
  const shown = Fn(() => {
    const drawn = frontFacing.toVar()
    If(frontFacing.not().and(underwaterFactorNode().greaterThan(0)), () => {
      drawn.assign(reflected.greaterThan(0.5))
    })
    return drawn
  })() as unknown as Node<'bool'>
  return { shown, colour: below }
}

function ggx(nh2: Node<'float'>, alpha: Node<'float'>) {
  const a2 = alpha.pow2()
  return a2.div(nh2.mul(a2.sub(1)).add(1).max(0.0001).pow2())
}

type WaterOptics = {
  water: NonNullable<SiteNode['water']>
  depth: Node<'float'>
  shore?: ResolvedWaterShore
  breakerDepth?: Node<'float'> | null
  /** False where the site draws no ground under the sheet: it then wears a bed of its own. */
  bedDrawn?: boolean
  atmosphere: Pick<
    SceneAtmosphereSource,
    'sunDirection' | 'sunColor' | 'sunIntensity' | 'skyColor'
  > | null
  detail: boolean
  horizon: boolean
  fogRadiance?: SceneAtmosphereSource['fogRadiance'] | null
  reflection?: SceneAtmosphereSource['reflectionRadiance']
  waveTime?: Node<'float'>
}

/** Both the masked ocean and the clipped site surface use the same optics.
 * Only the coastal path already bound to sky PMREM supplies a reflection sampler. */
export function applyWaterOptics(
  m: MeshPhysicalNodeMaterial,
  {
    water,
    depth,
    shore,
    breakerDepth = depth,
    bedDrawn = true,
    atmosphere,
    detail,
    horizon,
    fogRadiance,
    reflection,
    waveTime = time,
  }: WaterOptics,
) {
  m.forceSinglePass = true
  m.userData.noRooms = true
  m.userData.skipPrepassDetail = true
  const p = positionWorld.xz
  const ray = positionWorld.sub(cameraPosition)
  const waves = buildCoastalWaveNodes(p, ray, waveTime, 1, detail)
  const { normal, distance } = waves
  m.normalNode = waves.normalNode
  m.roughnessNode = waves.roughnessNode
  const dir = ray.div(distance.max(0.001))
  const facing = normal.dot(dir.negate()).clamp()
  const fresnel = facing.oneMinus().pow(5).mul(0.9796).add(0.0204)
  // Snell limits the underwater path even at grazing incidence (air/water 1:1.333).
  const cosT = facing.pow2().mul(0.5625).add(0.4375).sqrt()
  const path = depth.max(0).div(cosT)
  // Flat survey beds end abruptly at the parcel bounds. Attenuate the
  // bottom return across the exposed shelf, independently of parcel shape.
  // Keep the measured depth for Snell, foam, caustics and shore contact.
  let bottomLight: Node<'float'> = float(1)
  if (shore?.mode === 'coast') {
    const offshore = p.dot(vec2(shore.dirX, shore.dirZ)).sub(shore.shoreCoord)
    const banks = rippleNoise(p.mul(0.013)).x.mul(35)
    bottomLight = smoothstep(18, 184, offshore.add(banks))
      .mul(smoothstep(2.2, 3.6, depth))
      .oneMinus()
  }
  const foam = breakerDepth ? surfFoam(p, breakerDepth, waves, waveTime) : float(0)
  const sun = atmosphere ? reference('sunDirection', 'vec3', atmosphere) : null
  const intensity = atmosphere ? reference('sunIntensity', 'float', atmosphere) : float(0)
  let caustics: Node<'vec3'> = vec3(0)
  if (sun && detail && breakerDepth)
    caustics = bedCaustics(p, depth, dir, waves, waveTime, sun).mul(smoothstep(0.2, 1.6, intensity))
  const { albedo, seen } = waterOverBed({
    depth,
    path,
    bottomLight,
    shallow: color(water.color ?? '#49c6bd').rgb,
    deep: color(water.deepColor ?? '#095d86').rgb,
    caustics,
    bed: !breakerDepth ? null : m.transparent && bedDrawn ? 'drawn' : 'painted',
  })
  const through = seen.mul(fresnel.oneMinus()).mul(foam.oneMinus()).min(0.95).toVar()
  m.colorNode = mix(albedo, color('#f4fafc'), foam)
  if (m.transparent) {
    const contact = smoothstep(0, 0.65, depth)
    const surface = fresnel.max(foam).mul(smoothstep(0, 0.14, breakerDepth?.min(depth) ?? depth))
    m.opacityNode = mix(contact, float(1), surface).mul(m.opacity).mul(through.oneMinus())
  }

  const reflected = dir.reflect(normal)
  // A color is a vec3 in the shader, but its TSL type only multiplies by scalars.
  const fog = (fogRadiance?.(dir) ?? color('#afcedc')) as Node<'vec3'>
  const zenith = atmosphere ? reference('skyColor', 'color', atmosphere).rgb : color('#6badd6').rgb
  const y = reflected.y.clamp()
  let sky = reflection?.(reflected) ?? mix(fog, zenith.mul(vec3(0.48, 0.68, 0.92)), y.sqrt())
  let direct: Node<'vec3'> = vec3(0)
  if (sun && atmosphere) {
    m.specularIntensityNode = float(0)
    const tint = reference('sunColor', 'color', atmosphere)
    const light = tint.mul(intensity).mul(smoothstep(0, 0.15, sun.y))
    if (!reflection) {
      // The daylight reflection callback can bind a PMREM. The clipped
      // ocean instead uses the existing atmospheric horizon and sun uniforms.
      const angle = reflected.dot(sun).clamp().sub(1)
      const aureole = angle.mul(96).exp().mul(0.14).add(angle.mul(9).exp().mul(0.04))
      const veil = smoothstep(0, 0.16, y).mul(smoothstep(0.16, 0.52, y).oneMinus())
      sky = sky.add(light.mul(aureole)).add(fog.mul(veil.mul(0.075)))
    }
    const h = sun.sub(dir)
    const nh2 = normal
      .dot(h.div(h.length().max(0.001)))
      .clamp()
      .pow2()
    const width = waves.roughnessNode
    const core = ggx(nh2, width).mul(0.0058)
    const sheen = ggx(nh2, width.add(0.16)).mul(0.0025)
    const glitter = core.add(sheen).mul(normal.dot(sun).clamp()).mul(intensity).min(4.2)
    const backlight = dir.dot(sun).clamp().pow(3).mul(0.65).add(0.35)
    const scatter = backlight
      .mul(waves.crestMask)
      .mul(facing.oneMinus().pow(1.8))
      .toVar('crestScatter')
    direct = tint.mul(glitter).add(light.mul(color('#18cdb6')).mul(scatter.mul(0.085)))
  }
  let radiance = mix(output.rgb, sky, fresnel.mul(foam.oneMinus()))
    .add(direct.mul(foam.oneMinus()))
    // Blending scales this by the opacity: undone here, so that a clear sea still shines.
    .div(through.oneMinus())
  if (horizon && fogRadiance) {
    const fade = horizonAerialFade(ray, { from: 460, to: 2650 })
    m.fog = false
    radiance = mix(radiance, fog.mul(paneTintNode()), fade).mul(windowGainNode())
  }
  m.outputNode = vec4(select(frontFacing, radiance, waterUnderside().colour), output.a)
}

export function CoastalWater({
  water,
  field,
  polygon,
  surround = null,
  solid,
}: {
  water: NonNullable<SiteNode['water']>
  field: TerrainField | null
  surround?: BufferGeometry | null
  polygon: SiteNode['polygon']['points']
  solid: boolean
}) {
  const atmosphere = useSceneAtmosphere()
  const theme = useViewer((state) => state.sceneAppearance)
  const quality = useViewer((state) => state.renderQuality)
  const detail = quality === 'high' || quality === 'ultra'
  const bathymetry = useMemo(() => {
    const { bytes, nx, nz, ...bounds } = bakeCoastalDepth(polygon, field, surround, water.levelM)
    const map = new DataTexture(bytes, nx, nz, RedFormat)
    map.minFilter = map.magFilter = LinearFilter
    map.needsUpdate = true
    return { map, ...bounds }
  }, [polygon, field, surround, water.levelM])
  useEffect(() => () => bathymetry.map.dispose(), [bathymetry])
  const material = useMemo(() => {
    const { cx, cz, innerX, innerZ, outerX, outerZ, map } = bathymetry
    const options = { transparent: true, side: DoubleSide }
    const m = solid
      ? new MeshLambertNodeMaterial({ ...options, opacity: water.opacity ?? 0.94 })
      : new MeshPhysicalNodeMaterial({ ...options, roughness: 0.19, envMapIntensity: 0 })
    const p = positionWorld.xz
    const local = p.sub(vec2(cx, cz))
    const inner = vec2(innerX, innerZ)
    const outer = vec2(outerX, outerZ)
    const d = local.abs()
    const uv = (
      surround
        ? d
            .div(inner)
            .min(1)
            .mul(INNER_FRACTION)
            .add(
              d
                .sub(inner)
                .max(0)
                .div(outer.sub(inner))
                .mul(1 - INNER_FRACTION),
            )
            .mul(local.sign())
        : local.div(inner)
    )
      .mul(0.5)
      .add(0.5)
    const shore = resolveWaterShore(field, polygon, water)
    const { dirX: dx, dirZ: dz, shoreCoord } = shore
    const offshore = p.dot(vec2(dx, dz)).sub(shoreCoord)
    const inside = insideLotNode(polygon, p)
    m.maskNode = inside.or(offshore.greaterThanEqual(-140)).and(waterUnderside().shown)
    if (!(m instanceof MeshPhysicalNodeMaterial)) {
      paintSolidWater(m, water, atmosphere?.fogRadiance)
      return m
    }
    const outside = d.sub(outer).max(0).length()
    const depth = mix(texture(map, uv.clamp()).r, float(1), smoothstep(0, 12, outside))
      .mul(bathymetry.maxDepth)
      .toVar()
    const colors = backdropColors(theme)
    const gradient = (y: typeof positionWorld.y) =>
      backdropGradient({
        dirY: y,
        background: color(colors.background),
        haze: color(colors.haze),
        sky: color(colors.sky),
        skyDeep: color(colors.skyDeep),
      })
    applyWaterOptics(m, {
      water,
      depth,
      shore,
      bedDrawn: surround !== null,
      atmosphere,
      detail,
      horizon: true,
      reflection: atmosphere?.reflectionRadiance ?? ((dir) => gradient(dir.y)),
      fogRadiance: atmosphere?.fogRadiance ?? ((dir) => gradient(dir.y)),
    })
    return m
  }, [bathymetry, field, polygon, water, theme, atmosphere, detail, surround, solid])
  useEffect(() => () => material.dispose(), [material])
  return (
    <mesh
      position={[bathymetry.cx, water.levelM, bathymetry.cz]}
      rotation={[-Math.PI / 2, 0, 0]}
      material={material}
      raycast={noopRaycast}
      receiveShadow
      userData={{ pascalExport: 'strip' }}
    >
      <planeGeometry args={[12000 + 2 * bathymetry.innerX, 12000 + 2 * bathymetry.innerZ]} />
    </mesh>
  )
}
