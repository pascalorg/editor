import { type Camera, MathUtils, type Object3D, Vector3 } from 'three'
import {
  exp,
  Fn,
  float,
  floor,
  fract,
  getViewPosition,
  If,
  int,
  isBackgroundDepth,
  ivec2,
  Loop,
  mix,
  normalize,
  screenCoordinate,
  screenUV,
  select,
  smoothstep,
  sqrt,
  textureLoad,
  textureSize,
  uniform,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  HalfFloatType,
  type Node,
  type NodeFrame,
  type PassNode,
  type Renderer,
  RGBAFormat,
  RTTNode,
  type TextureNode,
} from 'three/webgpu'
import { requestViewerFrame } from '../frame-demand'
import type { DaylightAtmosphereSource } from './look'
import { type StainedGlassMap, stainedGlass, stainedLight } from './stained-glass-cookie'
import { type SunMap, sunAt, sunMaps } from './sun-shafts'
import { underwaterNow } from './underwater-volume'

/**
 * Sunlight on the dust and the haze of the air, wherever the scene lets the sun through: down a nave
 * from its clerestory, through a doorway, under trees. Each pixel walks its sight line through the
 * sun's own shadow maps, so a shaft stands in the world and needs no sun in the frame. No shadow is
 * drawn for it and no material knows of it: a half-size pass, and one texture more in the composite.
 * Behind stained glass it takes the colours of the glass (`stained-glass-cookie.ts`).
 */

type Scalar = Node<'float'>
type RGB = Node<'vec3'>
type RG = Node<'vec2'>

/** Metres of air one sight line crosses at most. Past it the aerial perspective takes over. */
export const GODRAY_REACH = 90
export const GODRAY_STEPS = 18
/** Metres of it whose haze is seen: past them only a beam still shows, down a nave to its crossing. */
const HAZE_REACH = 55
const RESOLUTION = 0.5

/** Light scattered per metre: by the dust a beam shows, and by clean air under the open sky. */
const DUST = 0.07
const HAZE = 0.006
/**
 * How far a coloured shaft hides what stands behind it, by the depth of its colour. Light only added
 * to pale stone turns pink. A shaft without a colour hides nothing: open air and clear glass keep
 * the picture they had.
 */
const VEIL = 0.35
/**
 * A real sun is hundreds of times brighter than the room it enters, and a rendered one a few times:
 * the scene's rooms are lit to be seen. This gives the air in the sun back some of that contrast.
 */
const SUN_OVER_ROOM = 2
/** Metres to the shade on both sides of a beam. Looked for at one distance in this span and twice it. */
const OPENING = [1, 2.2] as const
/** What the air itself takes back per metre of the way to the eye. */
const EXTINCTION = 0.018

export type GodraySun = Pick<
  DaylightAtmosphereSource,
  'sunDirection' | 'sunColor' | 'sunIntensity' | 'elevation'
>

export const volumetricGodraysUniforms = {
  /** The author's share: 0 is the picture without shafts, 1 the measured one. */
  strength: uniform(1),
}

/** Turns the shafts off and on between two frames, without a recompile. */
export function setVolumetricGodraysEnabled(enabled: boolean): void {
  volumetricGodraysUniforms.strength.value = enabled ? 1 : 0
  requestViewerFrame('godrays')
}

/**
 * How much of a clear day's shafts there are, 0 to 1. Exactly 0 with the sun under two degrees (the
 * key is the moon's then), without a sun, and under a closed sky, whose light has no direction.
 */
export function godrayStrength(
  { elevation, sunIntensity }: Pick<GodraySun, 'elevation' | 'sunIntensity'>,
  cover: number,
): number {
  if (elevation <= 2 || sunIntensity <= 0) return 0
  return (
    MathUtils.smoothstep(elevation, 2, 8) *
    MathUtils.smoothstep(sunIntensity, 0, 0.9) *
    (1 - MathUtils.smoothstep(cover, 0.35, 0.9))
  )
}

const lobe = (cosine: Scalar, g: number): Scalar => {
  const spread = cosine.mul(-2 * g).add(1 + g * g)
  return float(1 - g * g).div(spread.mul(sqrt(spread)))
}

/**
 * Light the air turns by the angle between the sight line and the sun, over what an even scatter
 * would: Henyey-Greenstein, brighter towards the sun, and a second lobe, almost even. Real dust
 * peaks far harder, but its sun is too bright to look at: here a low one stands in the frame of a
 * walk, and a steep lobe turns each beam that comes at the eye into a star over the wall behind it.
 */
export function godrayPhase(cosine: Scalar): Scalar {
  return lobe(cosine, 0.35).mul(0.5).add(lobe(cosine, 0.05).mul(0.5))
}

type Sight = { depth: TextureNode; inverse: Node<'mat4'> }

/** Unit view-space direction of a pixel in xyz, and the metres of air in front of it. */
function sightLine({ depth, inverse }: Sight, uv: RG): Node<'vec4'> {
  return Fn(() => {
    const size = vec2(textureSize(depth) as unknown as Node<'uvec2'>).toVar()
    const pixel = floor(uv.mul(size)).clamp(vec2(0), size.sub(1)).toVar()
    const z = textureLoad(depth, ivec2(pixel)).r.toVar()
    const sky = isBackgroundDepth(z).toVar()
    // The far plane may lie at infinity. Any other depth of the pixel has the same direction.
    const point = getViewPosition(pixel.add(0.5).div(size), select(sky, 0.5, z), inverse).toVar()
    const away = point.length().toVar()
    return vec4(point.div(away), select(sky, GODRAY_REACH, away.min(GODRAY_REACH)))
  })() as unknown as Node<'vec4'>
}

/** The two by two Bayer matrix, in quarters. */
const bayer = ({ x, y }: RG): Scalar => fract(x.div(2).add(y.mul(y).mul(0.75)))

/**
 * The march: light the air sends to the eye by channel, as a share of the sun's own radiance spread
 * evenly, and in alpha the metres it crossed. Shadow maps are orthographic, so places in them are
 * linear along the ray.
 */
export function marchGodrays({
  depth,
  inverse,
  world,
  toSun,
  near,
  far,
  stained,
}: Sight & {
  world: Node<'mat4'>
  toSun: RGB
  /** The cascade around the eye, and the one that holds the building. */
  near: SunMap
  far: SunMap
  stained: StainedGlassMap
}): Node<'vec4'> {
  return Fn(() => {
    const sight = sightLine({ depth, inverse }, screenUV).toVar()
    const reach = sight.w.toVar()
    const direction = normalize(world.mul(vec4(sight.xyz, 0)).xyz).toVar()
    const eye = world.mul(vec4(0, 0, 0, 1)).xyz.toVar()
    const end = eye.add(direction.mul(reach)).toVar()
    const span = ({ matrix }: { matrix: Node<'mat4'> }) =>
      [eye, end].map((point) => matrix.mul(vec4(point, 1)).xyz.toVar()) as unknown as [RGB, RGB]
    const [near0, near1] = span(near)
    const [far0, far1] = span(far)
    const [glass0, glass1] = span(stained)

    // Sixteen offsets, one for each pixel of a 4 by 4 tile, in the order of a Bayer matrix. The
    // blur spans one tile wherever it stands, so it holds each offset once and leaves no grain.
    const tile = floor(screenCoordinate.xy).mod(4).toVar()
    const jitter = bayer(tile)
      .add(bayer(floor(tile.div(2))).div(4))
      .add(1 / 32)
      .toVar()
    const lit = float(0).toVar()
    const aired = float(0).toVar()
    // Light in rgb, and in alpha the air that sends it, whatever the colour it was given.
    const open = vec4(0).toVar()
    const dusty = vec4(0).toVar()
    Loop(GODRAY_STEPS, ({ i }) => {
      const along = float(i).add(jitter).div(GODRAY_STEPS).toVar()
      const close = mix(near0, near1, along).toVar()
      const wide = mix(far0, far1, along).toVar()
      const across = mix(OPENING[0], OPENING[1], fract(jitter.mul(7).add(float(i).mul(0.618))))
      // Past both maps nothing is known to cast: the air there lies in the open.
      const air = { sun: float(1).toVar(), beam: float(0).toVar() }
      const width = across.toVar()
      sunAt(near, close, width, air, () => sunAt(far, wide, width, air))
      const away = along.mul(reach).toVar()
      const seen = vec4(air.sun.mul(exp(away.mul(-EXTINCTION)))).toVar()
      If(stained.ready.greaterThan(0).and(air.sun.greaterThan(0)), () => {
        const glass = stainedLight(stained, mix(glass0, glass1, along).toVar()).toVar()
        // The middle of a rose thirteen metres wide has no shade beside it, and its light is a beam
        // all the same. Past the map of the building nobody knows whether the sun gets there.
        const off = wide.sub(0.5).abs()
        const known = off.x.max(off.y).max(off.z).lessThan(0.499)
        air.beam.assign(air.beam.max(select(known, glass.a, 0)))
        seen.mulAssign(vec4(glass.rgb, 1))
      })
      const hazy = select(away.lessThan(HAZE_REACH), float(1), float(0)).toVar()
      aired.addAssign(hazy)
      lit.addAssign(air.sun.mul(hazy))
      open.addAssign(seen.mul(air.beam.oneMinus()).mul(hazy))
      dusty.addAssign(seen.mul(air.beam))
    })
    // Haze is only seen against air in the shade. Sunlit all along, a sight line shows none, and the
    // open air keeps its colours whatever the sun.
    const haze = smoothstep(0.02, 0.3, lit.div(aired.max(1)).oneMinus()).mul(HAZE)
    const depthOfAir = open.mul(haze).add(dusty.mul(DUST)).mul(reach.div(GODRAY_STEPS)).toVar()
    const phase = godrayPhase(direction.dot(toSun).clamp(-1, 1))
    // The air fills up as one, not channel by channel: a long way through ruby would end up white.
    const colour = depthOfAir.rgb.div(depthOfAir.a.max(1e-6))
    return vec4(colour.mul(exp(depthOfAir.a.negate()).oneMinus()).mul(phase), reach)
  })() as unknown as Node<'vec4'>
}

/** 1 for a sample whose sight line ends where this one does, 0 past a silhouette. */
const together = (other: Scalar, reach: Scalar): Scalar => {
  const apart = other.sub(reach).div(reach.mul(0.04).add(0.05))
  return exp(apart.mul(apart).negate())
}

/** The march without its grain: the mean of a tile of it, short of what stands before or behind. */
export function blurGodrays(march: TextureNode): Node<'vec4'> {
  return Fn(() => {
    const last = vec2(textureSize(march) as unknown as Node<'uvec2'>)
      .sub(1)
      .toVar()
    const pixel = floor(screenCoordinate.xy).toVar()
    const reach = textureLoad(march, ivec2(pixel)).a.toVar()
    const sum = vec4(0).toVar()
    Loop(16, ({ i }) => {
      const tap = pixel.add(vec2(int(i).mod(4), int(i).div(4))).sub(2)
      const { rgb, a } = textureLoad(march, ivec2(tap.clamp(vec2(0), last))).toVar()
      sum.addAssign(vec4(rgb, 1).mul(together(a, reach).add(1e-4)))
    })
    return vec4(sum.rgb.div(sum.a), reach)
  })() as unknown as Node<'vec4'>
}

/** The blurred march at full size: a shaft behind a pillar stops at the pillar's own pixels. */
export function upsampleGodrays(low: TextureNode, sight: Sight): RGB {
  return Fn(() => {
    const reach = sightLine(sight, screenUV).w.toVar()
    const size = vec2(textureSize(low) as unknown as Node<'uvec2'>).toVar()
    const at = screenUV.mul(size).sub(0.5).toVar()
    const corner = floor(at).toVar()
    const part = at.sub(corner).toVar()
    const sum = vec4(0).toVar()
    for (const [x, y] of [
      [0, 0],
      [1, 0],
      [0, 1],
      [1, 1],
    ] as const) {
      const texel = corner.add(vec2(x, y)).clamp(vec2(0), size.sub(1))
      const tap = textureLoad(low, ivec2(texel)).toVar()
      const area = (x ? part.x : part.x.oneMinus()).mul(y ? part.y : part.y.oneMinus())
      sum.addAssign(vec4(tap.rgb, 1).mul(area.add(0.01).mul(together(tap.a, reach).add(1e-4))))
    }
    return sum.rgb.div(sum.a)
  })() as unknown as RGB
}

/** One half-size pass: the light the air of each pixel sends, and in alpha the metres of it. */
class GodrayPass extends RTTNode {
  constructor(
    node: Node<'vec4'>,
    name: string,
    private readonly before: (frame: NodeFrame) => boolean,
    private readonly release: () => void = () => {},
  ) {
    super(node, null, null, {
      depthBuffer: false,
      format: RGBAFormat,
      type: HalfFloatType,
      resolutionScale: RESOLUTION,
    })
    this.name = name
  }

  /** Drawn only while it shows. */
  override updateBefore(frame: NodeFrame): undefined {
    if (this.before(frame)) super.updateBefore(frame)
  }

  override dispose() {
    this.release()
    super.dispose()
  }
}

/**
 * Adds the shafts to the linear picture, over the sky and glass as over solids, before temporal
 * anti-aliasing. With `enabled` false it is `color`, the same node, and nothing is made.
 */
export function volumetricGodrays({
  color,
  beauty,
  scene,
  sun,
  weatherCover,
  effects,
  enabled,
}: {
  color: RGB
  /** The scene pass, with a single-sample depth and a perspective camera. */
  beauty: PassNode
  scene: Object3D
  /** Read live: the atmosphere moves it in place. */
  sun: GodraySun
  /** Cloud cover now, 0 to 1. */
  weatherCover: () => number
  /** What the pipeline disposes of with itself. */
  effects: { dispose(): void }[]
  /** Ultra's daylight presentation only. */
  enabled: boolean
}): RGB {
  const camera = beauty.camera as Camera & { isPerspectiveCamera?: boolean }
  if (!enabled || camera.isPerspectiveCamera !== true) return color
  const depth = beauty.getTextureNode('depth')
  const inverse = uniform(camera.projectionMatrixInverse)
  const toSun = uniform(new Vector3(0, 1, 0))
  /** What the sun sends into air that scatters evenly. Black without shafts. */
  const light = uniform(new Vector3())
  const maps = sunMaps(scene)
  const glass = stainedGlass(scene)

  const follow = (renderer: Renderer) => {
    const { toneMappingExposure } = renderer
    const strength =
      volumetricGodraysUniforms.strength.value *
      godrayStrength(sun, weatherCover()) *
      (1 - underwaterNow().factor)
    const cast = strength > 0 && maps.follow()
    // An eye that has opened up to a dim room already sees most of that contrast.
    const gain = SUN_OVER_ROOM / Math.max(1, toneMappingExposure) ** 0.7
    const { r, g, b } = sun.sunColor
    light.value
      .set(r, g, b)
      .multiplyScalar(cast ? (gain * strength * sun.sunIntensity) / (4 * Math.PI) : 0)
    toSun.value.copy(sun.sunDirection).normalize()
    if (cast) glass.follow(renderer, toSun.value)
    return cast
  }

  let shown = false
  const march = new GodrayPass(
    marchGodrays({
      depth,
      inverse: inverse as Node<'mat4'>,
      world: uniform(camera.matrixWorld) as Node<'mat4'>,
      toSun: toSun as RGB,
      near: maps.near,
      far: maps.far,
      stained: glass.nodes,
    }),
    'Daylight_Godrays',
    () => shown,
    () => {
      maps.dispose()
      glass.dispose()
    },
  )
  const low = new GodrayPass(blurGodrays(march), 'Daylight_GodraysBlur', (frame) => {
    // The beauty pass draws the shadow maps, and may replace them.
    frame.updateBeforeNode(beauty)
    shown = follow(frame.renderer as Renderer)
    return shown
  })
  effects.push(march, low)
  return Fn(() => {
    // Outside the branch, or the graph behind the picture would be emitted again inside it.
    const out = vec3(color).toVar()
    If(light.x.greaterThan(0), () => {
      const seen = upsampleGodrays(low, { depth, inverse: inverse as Node<'mat4'> }).toVar()
      const colour = seen.r.max(seen.g).max(seen.b).sub(seen.r.min(seen.g).min(seen.b))
      out.mulAssign(colour.mul(VEIL).min(VEIL).oneMinus())
      out.addAssign(light.mul(seen))
    })
    return out
  })() as unknown as RGB
}
