import { type Camera, Color, Vector2, Vector3 } from 'three'
import {
  dot,
  Fn,
  float,
  fract,
  If,
  max,
  min,
  mix,
  normalize,
  renderGroup,
  smoothstep,
  uniform,
  vec3,
} from 'three/tsl'
import type { Node } from 'three/webgpu'
import { isDaylightAtmosphere } from './look'
import { daylightRooms } from './rooms'
import { daylightUniforms, getActiveDaylightAtmosphere } from './runtime'
import { windowGainNode } from './window-radiance'

type Float = Node<'float'>
type Vec3 = Node<'vec3'>

/** Storeys and bays of the schematic city are about this wide and tall, in metres. */
const CELL_M = 3.4
/** Height of the shops and lobbies along the street, in metres. */
export const STREET_M = 4.6

/** One fragment of the schematic city, and the building it belongs to. */
export type CityFragment = {
  /** Bays along the wall, storeys down from the roof, both from `aFacade`. */
  bay: Vec3
  /** Bays and storeys a pixel spans. */
  step: Vec3
  /** Metres from the middle of the plan along its two streets, and above the ground. */
  plan: Vec3
  /** Half the plan, and the height of the roof. */
  size: Vec3
  /** 0–1, the same all over a building. */
  seed: Float
  /** Metres a pixel spans. */
  texel: Float
  normal: Vec3
  /** From the camera to the fragment, in metres. */
  ray: Vec3
}

/**
 * The light outdoors, from the atmosphere's own numbers. The city is a Lambert mesh, which never
 * reads the scene's environment map: it had no sky light at all, so its shaded walls were black.
 *
 * In the render group: the exposure and the horizon ease on every frame, and each block of the city
 * would upload them again.
 */
export const cityLight = {
  sunDirection: uniform(new Vector3(0, 1, 0)).setGroup(renderGroup),
  /** What the sun, or the moon, sends to a surface that faces it. */
  sun: uniform(new Color(0, 0, 0)).setGroup(renderGroup),
  /** Radiance of a white roof under the sky alone. */
  sky: uniform(new Color(0, 0, 0)).setGroup(renderGroup),
  /** Undoes the white balance: a room full of lamps would turn every amber window grey. */
  lamp: uniform(new Color(1, 1, 1)).setGroup(renderGroup),
  /** 1 = no later pass puts haze over the city (see `updateCityLight`). */
  haze: uniform(0).setGroup(renderGroup),
  hazeRange: uniform(new Vector2(250, 2600)).setGroup(renderGroup),
}

export function updateCityLight(camera: Pick<Camera, 'position'> | null | undefined) {
  const source = getActiveDaylightAtmosphere()
  if (!isDaylightAtmosphere(source)) return
  cityLight.sunDirection.value.copy(source.sunDirection)
  cityLight.sun.value.copy(source.sunColor).multiplyScalar(source.sunIntensity)
  cityLight.sky.value.copy(source.skyColor)
  const { x, y, z } = source.whiteBalance
  cityLight.lamp.value.setRGB(1 / Math.max(x, 0.1), 1 / Math.max(y, 0.1), 1 / Math.max(z, 0.1))
  cityLight.hazeRange.value.set(source.fogStart, source.fogEnd)
  // The post pass hazes the view from outside, and from a room it knows a window of. The grounds
  // haze themselves, so from any other room the city alone would stand out crisp at two kilometres.
  const { room, inside } = camera
    ? daylightRooms.isEnclosedAt(camera.position)
    : { room: -1, inside: false }
  cityLight.haze.value = inside && !((daylightRooms.rooms[room]?.skyVisibility ?? 0) > 0) ? 1 : 0
}
cityLight.sky.onRenderUpdate(({ camera }) => {
  updateCityLight(camera)
  return cityLight.sky.value
})

const outdoorLight = () => ({
  sunDirection: cityLight.sunDirection,
  sun: cityLight.sun.rgb,
  sky: cityLight.sky.rgb,
})

const rgb = (hex: string) => vec3(...new Color(hex).toArray())

/** Share of a pixel `width` cells wide that lies within `half` of the middle of a cell. */
export function pulse(x: Float, half: Float, width: Float): Float {
  const w = width.max(1e-3)
  const area = (at: Float) =>
    at
      .floor()
      .mul(half.mul(2))
      .add(at.fract().sub(0.5).add(half).clamp(0, half.mul(2)))
  const share = area(x.add(w.mul(0.5)))
    .sub(area(x.sub(w.mul(0.5))))
    .div(w)
  // Wider than a few cells, what is left of the pattern is a moiré.
  return mix(share, half.mul(2), smoothstep(1.5, 4, w))
}

/** Share of a pixel `width` metres wide that lies between `lo` and `hi`. */
export function band(x: Float, lo: number, hi: number, width: Float): Float {
  const w = width.max(1e-3)
  const past = (edge: number) => x.sub(edge).div(w).add(0.5).clamp(0, 1)
  return past(lo).sub(past(hi))
}

/** What kind of building it is. All the same on each of its walls, by day and by night. */
export function buildingKind({ seed, size }: Pick<CityFragment, 'seed' | 'size'>) {
  const dice = fract(seed.mul(vec3(71.7, 313.3, 733.1))).toVar()
  const height = size.z
  const tall = smoothstep(40, 62, height)
  /** 1 = a glass curtain wall: most towers, some of the blocks between them, no house. */
  const curtain = dice.x
    .lessThan(mix(0.3, 0.8, tall))
    .and(height.greaterThan(13))
    .select(float(1), float(0))
    .toVar()
  const house = smoothstep(11, 15, height).oneMinus()
  return { dice, tall, curtain, house }
}

/** The mast on a tower, and the volume it stands on (`schematic-skyline.ts`), above its roof. */
const crownParts = ({ plan, size }: CityFragment) => ({
  mast: size.x.lessThan(2).select(float(1), float(0)),
  crown: smoothstep(0, 0.1, plan.z.sub(size.z)),
})

/** Flat roofs: a deck of gravel or membrane, the plant on it, and the parapet around them. */
function roofLight(at: CityFragment): Vec3 {
  const { dice } = buildingKind(at)
  const { sun, sky, sunDirection } = outdoorLight()
  const across = at.plan.x
  const along = at.plan.y
  const toEdge = min(at.size.x.sub(across.abs()), at.size.y.sub(along.abs()))
  const deck = mix(
    mix(rgb('#a3988a'), rgb('#c8c2b6'), smoothstep(0.35, 0.65, dice.y)),
    rgb('#8d8b88'),
    smoothstep(0.75, 0.85, dice.z),
  )
  // The machine room, and the stair head across the roof from it: solid boxes, never a grid, which
  // from the air reads as windows.
  const box = (offset: Float, half: Float) => {
    const past = min(
      half.mul(at.size.x).sub(across.sub(offset.mul(at.size.x)).abs()),
      half.mul(at.size.y).sub(along.sub(offset.mul(at.size.y)).abs()),
    )
    return { on: past.div(at.texel.max(1e-3)).add(0.5).clamp(0, 1), past }
  }
  const room = box(dice.x.sub(0.5).mul(0.5), dice.y.mul(0.12).add(0.26))
  const stair = box(dice.x.lessThan(0.5).select(float(0.55), float(-0.55)), float(0.13))
  const plant = room.on.max(stair.on)
  const foot = smoothstep(-1.6, 0, max(room.past, stair.past)).mul(plant.oneMinus()).mul(0.35)
  const parapet = band(toEdge, -1, 0.7, at.texel)
  // The parapet keeps some of the sky, and a low sun, off the deck beside it.
  const shade = band(toEdge, 0.7, 2.2, at.texel).mul(0.38).max(foot).oneMinus()
  const albedo = mix(
    mix(deck, mix(rgb('#8f9092'), rgb('#d3cec4'), dice.y), plant),
    rgb('#d8d0c2'),
    parapet,
  )
  return albedo.mul(shade).mul(sky.add(sun.mul(sunDirection.y.max(0).div(Math.PI))))
}

/** Curtain walls, ribbon windows and punched ones, under the sky, the sun and the lit ground. */
function wallLight(at: CityFragment, horizon: (direction: Vec3) => Vec3): Vec3 {
  const { dice, tall, curtain, house } = buildingKind(at)
  const { mast, crown } = crownParts(at)
  const { sun, sky, sunDirection } = outdoorLight()
  const { bay, step, normal, plan, size, texel } = at
  const above = plan.z

  const ribbon = dice.y.lessThan(0.5).select(float(1), float(0)).mul(house.oneMinus())
  const openX = mix(mix(0.25, 0.47, ribbon), 0.46, curtain)
  const openY = mix(mix(0.25, 0.2, ribbon), 0.34, curtain)
  // A pier every sixth bay and a plant floor every sixteenth storey still read from far away.
  const pier = pulse(bay.x.div(6), mix(0.5, 0.475, tall), step.x.div(6))
  const plantFloor = pulse(bay.y.div(16).add(dice.z), mix(0.5, 0.468, tall), step.y.div(16))
  const upper = pulse(bay.x, openX, step.x)
    .mul(pulse(bay.y, openY, step.y))
    .mul(pier)
    .mul(plantFloor)
  const shops = pulse(bay.x.div(2), float(0.43), step.x.div(2))
  const street = band(above, 0.4, STREET_M, texel).mul(house.oneMinus())
  const cornice = band(size.z.sub(above), -1, 1.3, texel)
  const glazed = mix(mix(upper, shops, street).mul(cornice.oneMinus()), curtain.mul(0.7), crown)
    .mul(mast.oneMinus())
    .toVar()

  // Seen from close, each pane has its own blind and hangs a touch out of true.
  const detail = smoothstep(0.3, 1, max(step.x, step.y)).oneMinus()
  const pane = fract(
    dot(vec3(bay.x.floor(), bay.y.floor(), at.seed.mul(173)), vec3(0.7548, 0.5698, 0.4301)).mul(
      43.77,
    ),
  )
  const stone = mix(
    mix(rgb('#dcd4c6'), rgb('#cfc0a6'), dice.z),
    rgb('#e9e5dc'),
    smoothstep(0.55, 0.65, dice.x),
  )
  const metal = mix(rgb('#b7bec3'), rgb('#b39f86'), smoothstep(0.7, 0.75, dice.y))
  const blueToTeal = smoothstep(0.38, 0.42, dice.y)
  const toBronze = smoothstep(0.7, 0.75, dice.y)
  const coating = mix(
    vec3(0.09, 0.1, 0.11),
    mix(
      mix(vec3(0.21, 0.27, 0.34), vec3(0.14, 0.27, 0.29), blueToTeal),
      vec3(0.31, 0.24, 0.17),
      toBronze,
    ),
    curtain,
  )
  const wall = mix(mix(stone, metal, curtain), rgb('#c9ccce'), mast)
  const behind = vec3(0.034, 0.041, 0.05).mul(mix(1, pane.mul(pane).mul(2.6).add(0.4), detail))

  // Neighbours hide the sky from the lower storeys, and a low sun from most of them.
  const open = mix(0.5, 1, smoothstep(-2, 34, above))
  const flat = sunDirection.xz.length().max(0.05)
  const shadow = min(
    mix(6, 24, dice.x).sub(sunDirection.y.div(flat).mul(26)),
    size.z.mul(0.5),
  ).toVar()
  const sunlit = dot(normal, sunDirection)
    .max(0)
    .mul(smoothstep(shadow.sub(2.5), shadow.add(2.5), above))
    .toVar()
  // The sky is brighter on the sun's side of it. The other half of what a wall sees is the ground.
  const facing = normal.xz.dot(sunDirection.xz).div(flat).mul(0.24).add(1)
  const ground = sky.add(sun.mul(sunDirection.y.max(0).div(Math.PI))).mul(vec3(0.34, 0.32, 0.28))
  const diffuse = sky
    .mul(facing.mul(open).mul(0.6))
    .add(ground.mul(0.5))
    .add(sun.mul(sunlit.div(Math.PI)))

  const view = normalize(at.ray)
  const cos = dot(normal, view).abs().toVar()
  const mirrored = view.sub(normal.mul(dot(normal, view).mul(2))).toVar()
  const rise = mirrored.y.add(pane.sub(0.5).mul(0.07).mul(detail))
  const image = mix(
    mix(horizon(mirrored).mul(daylightUniforms.ultraSkyScale), sky, smoothstep(0, 0.7, rise)),
    ground,
    smoothstep(0.02, 0.45, rise.negate()),
  ).mul(open)
  const grazing = cos.oneMinus().pow(5)
  const fresnel = mix(coating, vec3(1), grazing.mul(0.8))
  // The sun in the glass: GGX at a roughness of 0.2, with the visibility folded into one term.
  const half = normalize(sunDirection.sub(view))
  const spread = dot(normal, half).max(0).pow(2).mul(-0.9984).add(1)
  const glint = float(0.0016 / Math.PI)
    .div(spread.mul(spread))
    .mul(0.25)
    .min(9)
    .mul(sunlit)
  const glass = behind.mul(diffuse).add(fresnel.mul(image)).add(fresnel.mul(sun).mul(glint))
  return mix(wall.mul(diffuse), glass, glazed)
}

/** The city by day, by dusk and under the moon: what it sends to the camera of the light outdoors. */
export function cityRadiance(at: CityFragment, horizon: (direction: Vec3) => Vec3): Vec3 {
  return Fn(() => {
    const light = vec3(0).toVar()
    If(at.normal.y.greaterThan(0.5), () => {
      light.assign(roofLight(at))
    }).Else(() => {
      light.assign(wallLight(at, horizon))
    })
    return light
  })()
}

/**
 * The lamps that are not windows, in display whites: lobbies and shops, the street they light, the
 * crowns of the towers. Never on a roof.
 */
export function cityLamps(at: CityFragment): Vec3 {
  return Fn(() => {
    const light = vec3(0).toVar()
    const night = daylightUniforms.ultraNightGlow
    If(night.greaterThan(0).and(at.normal.y.abs().lessThan(0.5)), () => {
      const { dice, curtain, house } = buildingKind(at)
      const { mast, crown } = crownParts(at)
      const { bay, step, plan, size, texel } = at
      const above = plan.z
      const amber = vec3(1, 0.7, 0.38)
      // One shop in four has closed. From afar the row has their average.
      const unit = fract(
        dot(vec3(bay.x.div(2).floor(), at.seed.mul(173), 1), vec3(0.7548, 0.5698, 0.31)).mul(43.77),
      )
      const open = mix(
        smoothstep(0.2, 0.3, unit).mul(unit.mul(0.6).add(0.7)),
        0.8,
        smoothstep(0.3, 1, step.x),
      )
      const lobby = band(above, 0.4, STREET_M, texel)
        .mul(pulse(bay.x.div(2), float(0.43), step.x.div(2)))
        .mul(mix(mix(0.35, 1.1, dice.z), 0.1, house))
        .mul(open)
      const lamps = above
        .max(0)
        .div(-6.5)
        .exp()
        .mul(mix(0.17, 0.07, house))
      light.assign(
        mix(amber, vec3(1, 0.8, 0.58), curtain)
          .mul(lobby)
          .add(amber.mul(lamps)),
      )

      If(size.z.greaterThan(60), () => {
        const accent = mix(
          mix(vec3(1, 0.76, 0.42), vec3(0.98, 0.98, 1), smoothstep(0.42, 0.46, dice.z)),
          vec3(0.24, 0.8, 1),
          smoothstep(0.82, 0.86, dice.z),
        )
        // On a wall one of the two distances to the edge of the plan is nil: this is the other.
        const toCorner = max(size.x.sub(plan.x.abs()), size.y.sub(plan.y.abs()))
        const fins = band(toCorner, -1, 0.9, texel)
          .mul(smoothstep(0.25, 1, above.div(size.z)))
          .mul(dice.y.lessThan(0.3).select(float(0.5), float(0)))
        const rim = band(size.z.sub(above), -0.5, 1.5, texel).mul(0.85)
        // The volume on the roof is lit from its foot.
        const uplight = crown.mul(above.sub(size.z).div(-9).exp()).mul(0.6)
        light.addAssign(
          accent.mul(rim.max(fins).mul(crown.oneMinus()).add(uplight)).mul(mast.oneMinus()),
        )
        light.addAssign(
          vec3(1, 0.2, 0.06)
            .mul(band(bay.y.mul(CELL_M), -1, 3, texel))
            .mul(mast.mul(2.6)),
        )
      })
      light.mulAssign(night)
    })
    return light
  })()
}

/**
 * The city in an Ultra view, in place of what the Lambert mesh sends (`plain`), which every other
 * look keeps to the last bit. `windows` are the lit ones, with the exposure undone.
 */
export function ultraCityLight({
  plain,
  windows,
  at,
  horizon,
  ownHaze,
}: {
  plain: Vec3
  windows: Vec3
  at: CityFragment
  /** Radiance of the horizon in a direction. */
  horizon: (direction: Vec3) => Vec3
  /** False where the renderer fogs this material itself. */
  ownHaze: boolean
}): Vec3 {
  return Fn(() => {
    const light = plain.toVar()
    // Off for the room probes too, which take the city in as they were calibrated to.
    If(daylightUniforms.ultraCloseLight.greaterThan(0), () => {
      const gain = windowGainNode().toVar()
      const lamps = cityLamps(at).mul(daylightUniforms.emitterExpInv).add(windows)
      light.assign(cityRadiance(at, horizon).mul(gain).add(lamps.mul(cityLight.lamp.rgb)))
      if (ownHaze) {
        const { x: from, y: to } = cityLight.hazeRange
        const distance = at.ray.length().toVar()
        // Never asked straight down, where the horizon has no direction and would answer NaN.
        If(cityLight.haze.greaterThan(0).and(distance.greaterThan(from)), () => {
          light.assign(mix(light, horizon(at.ray).mul(gain), smoothstep(from, to, distance)))
        })
      }
    })
    return light
  })()
}
