import type { Texture } from 'three'
import {
  cameraPosition,
  diffuseColor,
  dot,
  Fn,
  float,
  If,
  int,
  luminance,
  materialReference,
  metalness,
  mix,
  normalize,
  normalWorldGeometry,
  positionWorld,
  pow,
  roughness,
  smoothstep,
  thickness,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { cityLight } from './city-facade'
import { ROOM_HEADER_STRIDE, type RoomLighting } from './rooms'
import { daylightUniforms } from './runtime'

/**
 * Stained glass is lit from its far side: what the eye gets is the sky and the sun on the outer face,
 * coloured by the glass and scattered by it, while lead and stone stop both. An opaque material shows
 * only the light of the room it hangs in, by which a rose window is a dark plaque.
 *
 * The light is read from what the material has already sampled, so it costs no texture, and from the
 * live sun and sky, so it goes with the weather and is gone at night.
 */

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

type Glass = {
  map?: Texture | null
  thicknessMap?: Texture | null
  transmission?: number
  roughnessMap?: Texture | null
  roughnessNode?: Node | null
  userData?: Record<string, unknown>
}

/** Share of the light on its outer face that coloured glass passes on, before its colour. */
const TRANSMITTANCE = 0.85
/**
 * An upright face sees half the sky, and through it the eye sees the brightest part, low down. The
 * exposure is that of a camera, too: to an eye used to a dim nave its windows are brighter still.
 */
const SKY_GAIN = 9
/** The same for the sun, which needs less of it to outshine the sky. */
const SUN_GAIN = 2
/** What the sun adds in the direction it travels, over an even scattering. */
const FORWARD = 1.6
/** Brightest a clear pane gets, × display white: past this, ruby and cobalt burn to pastel. */
const PEAK = 1.2
/** Beer-Lambert: the pictured colour is that of light that crossed the glass once and came back. */
const DEPTH = 1.3
/** How far the colour of a pane is drawn from its own grey. */
const SATURATION = 1.25
/** Luminance of the sky at which the glass is out, at night, and at which dusk still colours it. */
const NIGHT_SKY = [0.005, 0.012] as const
/** Metres behind a pane at which the outdoors, or another room, is looked for: past any wall. */
const BEHIND = 1.6

/**
 * Whether light comes through a material in the colours of its map. Clear glass has no map, and
 * stone, wood or paint let nothing through. The panes of windows and doors have `frostedEmission`.
 */
export function isStainedGlassMaterial(material: unknown): boolean {
  const { map, thicknessMap, transmission, userData } = material as Glass
  if (!map || userData?.isOpeningGlass === true || userData?.isWaterReflector === true) return false
  return !!thicknessMap || (transmission ?? 0) > 0 || userData?.isStainedGlass === true
}

/**
 * How much of its light a texel passes on, 0 on lead and stone. `thin` is the thickness map, white
 * where light crosses, and `rough` the polish, which is the glass alone. Old glass is as dark in a
 * photograph as lead is: its luminance would put out half the panes, so of the colour only the
 * strongest channel counts, and only against black.
 */
export function glassMask({
  albedo,
  metal,
  thin,
  rough,
}: {
  albedo: Vec3
  metal: Float
  thin?: Float
  rough?: Float
}): Float {
  const peak = albedo.x.max(albedo.y).max(albedo.z)
  const solid = metal.oneMinus().clamp()
  // Without a map of what is glass, the colour alone has to tell lead from it.
  if (!thin && !rough) return smoothstep(0.05, 0.16, peak).mul(solid)
  let glass: Float = smoothstep(0.02, 0.08, peak).mul(solid)
  if (rough) glass = glass.mul(smoothstep(0.6, 0.8, rough).oneMinus())
  if (thin) glass = glass.mul(smoothstep(0.2, 0.6, thin)).mul(pow(thin.clamp(), float(1.2)))
  return glass
}

/** The colour light has once through the glass: its hue deepened, its strongest channel kept. */
export function glassTint(albedo: Vec3): Vec3 {
  const peak = albedo.x.max(albedo.y).max(albedo.z).max(1e-3)
  const deep = pow(albedo.div(peak).clamp(), vec3(DEPTH))
  const vivid = mix(vec3(luminance(deep)), deep, SATURATION).clamp()
  return vivid.mul(mix(0.45, 1, smoothstep(0.05, 0.5, peak)))
}

/**
 * Light the outer face scatters towards the eye, for a sky of radiance `sky` and a `sun` it faces by
 * `facing`. `along` is how straight the eye looks into the sun through the pane.
 */
export function backlight({
  sky,
  sun,
  facing,
  along,
}: {
  sky: Vec3
  sun: Vec3
  facing: Float
  along: Float
}): Vec3 {
  const lobe = pow(along.max(0), float(3)).mul(FORWARD).add(1)
  const direct = sun.mul(facing.max(0)).mul(lobe).div(Math.PI)
  const daylight = smoothstep(...NIGHT_SKY, luminance(sky))
  return sky.mul(SKY_GAIN).add(direct.mul(SUN_GAIN)).mul(TRANSMITTANCE).mul(daylight)
}

/** Keeps `light` as it is while dim, and lets none of it pass `PEAK` display whites, hue kept. */
export function withinDisplay(light: Vec3, exposureInverse: Float): Vec3 {
  const white = exposureInverse.mul(PEAK)
  const level = light.x.max(light.y).max(light.z).div(white).max(1e-4)
  return light.mul(level.negate().exp().oneMinus().div(level))
}

/** 1 where a point has the open air around it, 0 in a room: a cabinet door has no sky behind it. */
function outdoors(point: Vec3, { roomAtNode, map }: RoomLighting): Float {
  return Fn(() => {
    const open = float(1).toVar()
    const room = int(roomAtNode(point) as Node<'int'>).toVar()
    If(room.greaterThanEqual(0), () => {
      const base = room.mul(ROOM_HEADER_STRIDE).toVar()
      const level = map.levelTexel1(map.lut.roomTexel(base.add(2)).z) as Node<'vec4'>
      const under = point.y.sub(level.z).lessThan(map.lut.roomTexel(base.add(3)).w.add(0.02))
      If(map.lut.roomTexel(base).x.greaterThan(0.5).and(under), () => {
        open.assign(0)
      })
    })
    return open
  })()
}

/** What a stained-glass material sends into the room from the light behind it. */
export function stainedGlassEmission(material: unknown, rooms: RoomLighting): Vec3 {
  const scale = materialReference('thickness', 'float') as unknown as Float
  const { roughnessMap, roughnessNode, thicknessMap, transmission = 0 } = material as Glass
  return Fn(() => {
    const light = vec3(0).toVar()
    // From the street the room behind is the dark side, and the glass is as good as black.
    const indoors = daylightUniforms.cameraOutside.oneMinus().toVar()
    const albedo = diffuseColor.rgb.toVar()
    const mask = glassMask({
      albedo,
      metal: metalness,
      rough: roughnessMap || roughnessNode ? roughness : undefined,
      // Three.js reads the map into `thickness`, times the material's own, for transmission only.
      thin: thicknessMap && transmission > 0 ? thickness.div(scale.max(1e-4)) : undefined,
    })
      .mul(indoors)
      .toVar()
    // Out here: three.js would keep what these set up to the branch, and later code reads it too.
    const view = normalize(positionWorld.sub(cameraPosition)).toVar()
    const out = normalWorldGeometry
      .mul(dot(normalWorldGeometry, view).lessThan(0).select(float(-1), float(1)))
      .toVar()
    const behind = positionWorld.add(out.mul(BEHIND)).toVar()
    If(mask.greaterThan(0.001), () => {
      const { sky, sun, sunDirection } = cityLight
      const falling = backlight({
        sky: sky.rgb,
        sun: sun.rgb,
        facing: dot(out, sunDirection),
        along: dot(view, sunDirection),
      })
      light.assign(
        withinDisplay(falling, daylightUniforms.emitterExpInv)
          .mul(glassTint(albedo))
          .mul(mask)
          .mul(outdoors(behind, rooms)),
      )
    })
    // What the refraction of the scene behind already shows is not scattered as well.
    return light.mul(1 - 0.4 * transmission)
  })()
}
