import type { PlantingNode } from '@pascal-app/core'
import {
  pendingSceneWork,
  requestShadowUpdate,
  requestViewerFrame,
  resolveCdnUrl,
} from '@pascal-app/viewer'
import {
  DoubleSide,
  type Material,
  NoColorSpace,
  RepeatWrapping,
  SRGBColorSpace,
  type Texture,
  TextureLoader,
  Vector2,
} from 'three'
import {
  attribute,
  Fn,
  float,
  fwidth,
  luminance,
  materialAO,
  materialColor,
  materialRoughness,
  mix,
  mx_cell_noise_float,
  mx_noise_float,
  normalLocal,
  normalMap,
  positionGeometry,
  positionLocal,
  positionPrevious,
  positionView,
  sin,
  smoothstep,
  texture,
  time,
  transformNormalToView,
  uv,
  vec2,
  vec3,
  vec4,
  vertexColor,
} from 'three/tsl'
import { MeshBasicNodeMaterial, MeshStandardNodeMaterial, type Node } from 'three/webgpu'
import { filmNoise, grainNoise, raggedNoise } from './weather-noise'

/**
 * Opt-in experiment (`?prepass`, or `?prepass=<pixels>` for the cutoff): plants first lay down their depth with a cheap cutout shader, then shade
 * only the nearest leaf at each pixel, so stacked cards are not each lit in full.
 */
const prepassParam =
  typeof window === 'undefined' ? null : new URLSearchParams(window.location.search).get('prepass')
export const PLANT_PREPASS = prepassParam !== null
/** Beds whose bounding sphere's radius is at least this many pixels on screen get the pre-pass. */
export const PLANT_PREPASS_PIXELS = Number(prepassParam) || 60

type PlantAtlas = 'plants' | 'seasons'
type MapSet = PlantAtlas | 'mulch' | 'soil'
type TextureState = 'pending' | 'ready' | 'failed'
const MAPS = ['basecolor', 'normal', 'orm'] as const
const RELIEF = { plants: 1.9, seasons: 1.9, mulch: 1.3, soil: 1.3 } as const

type Weather = PlantingNode['weather']
type Maps = [Texture, Texture, Texture]
type MapEntry = {
  state: TextureState
  maps?: Maps
  /** One material per weather, all drawing the same maps. */
  looks: Map<Weather, MeshStandardNodeMaterial>
}
const library = new Map<MapSet, MapEntry>()
type Settled = (state: 'ready' | 'failed') => void
const waiting = { plants: new Set<Settled>(), seasons: new Set<Settled>() }
const isAtlas = (set: MapSet): set is PlantAtlas => set === 'plants' || set === 'seasons'
// A capture or bake taken before the atlas lands would show a bare bed.
const pending = pendingSceneWork('planting-textures')

/**
 * Runs once, now or when the atlas has landed or cannot be had. Without its cutout a sprig is a
 * solid rectangle, so a bed hides its meshes until then. Hiding the material instead would outlast
 * the wait on a selected bed, which draws with a copy of it.
 */
export function onPlantAtlasSettled(atlas: PlantAtlas, settled: Settled) {
  const { state } = mapsOf(atlas)
  if (state === 'pending') waiting[atlas].add(settled)
  else settled(state)
}

function settle(set: MapSet, state: 'ready' | 'failed') {
  const entry = library.get(set)
  if (!entry) return
  if (entry.state !== 'pending') return
  entry.state = state
  pending.set([...library.values()].some((other) => other.state === 'pending'))
  if (!isAtlas(set)) {
    if (state === 'failed') for (const material of entry.looks.values()) plainGround(set, material)
  } else {
    for (const settled of waiting[set]) settled(state)
    waiting[set].clear()
  }
  requestShadowUpdate()
  requestViewerFrame('planting-textures')
}

/** Bare earth for a bed whose soil maps cannot be had. */
function plainGround(set: MapSet, material: MeshStandardNodeMaterial) {
  material.map = material.normalMap = material.roughnessMap = material.aoMap = null
  material.colorNode = material.normalNode = null
  material.roughnessNode = material.aoNode = null
  material.color.set(set === 'soil' ? '#594333' : '#49392b')
  material.needsUpdate = true
}

/** Left without a Pascal texture ref: bakes resolve those to KTX2 only, so these embed. */
function loadMaps(set: MapSet): Maps {
  const loader = new TextureLoader()
  let left = MAPS.length
  pending.set(true)
  return MAPS.map((map) => {
    const loaded = loader.load(
      resolveCdnUrl(`/material/planting/${set}_${map}.webp`) as string,
      () => {
        if (--left === 0) settle(set, 'ready')
      },
      undefined,
      () => settle(set, 'failed'),
    )
    loaded.colorSpace = map === 'basecolor' ? SRGBColorSpace : NoColorSpace
    loaded.anisotropy = 8
    if (!isAtlas(set)) loaded.wrapS = loaded.wrapT = RepeatWrapping
    loaded.name = `planting-${set}-${map}`
    return loaded
  }) as Maps
}

/** Drops standing on a wet leaf: the slope each gives the surface. Gone before they would shimmer. */
const beads = Fn(() => {
  const at = uv().mul(260)
  const cell = at.floor()
  // One draw a cell, stretched into three: where its drop stands, and how large it is.
  const draw = mx_cell_noise_float(cell)
  const jitter = vec2(draw, draw.mul(61).fract()).sub(0.5)
  const away = at.fract().sub(0.5).sub(jitter.mul(0.4))
  const size = draw.mul(977).fract().mul(0.42).sub(0.14).max(0.001)
  const near = float(1).sub(smoothstep(0.25, 0.9, fwidth(at).length()))
  return away
    .div(size)
    .mul(float(1).sub(smoothstep(size.mul(0.8), size, away.length())))
    .mul(1.6)
    .mul(near)
})

/** Snow on whatever faces the sky, broken up so leaves and soil show at its edge. */
const snowCover = (from: number, to: number) => {
  const { broad, fine } = raggedNoise(positionGeometry, 9, 38)
  return smoothstep(from, to, normalLocal.y.add(broad.mul(0.3)).add(fine.mul(0.22)))
}
const SNOW_TINT = vec3(0.74, 0.79, 0.87)

function underSnow(material: MeshStandardNodeMaterial, cover: Node<'float'>) {
  const bare = materialColor.mul(vec4(vertexColor().rgb, 1))
  material.vertexColors = false
  material.colorNode = vec4(mix(bare.rgb, SNOW_TINT, cover), bare.a)
  material.roughnessNode = mix(materialRoughness, float(0.82), cover)
  if (material.aoMap) material.aoNode = mix(materialAO, float(1), cover)
}

/**
 * Wet leaves are deeper in colour, and shine in streaks where water lies: gloss all over would
 * turn a whole sprig white at once, as its cards share the crown's normal.
 */
function wetLeaves(material: MeshStandardNodeMaterial) {
  const bare = materialColor.mul(vec4(vertexColor().rgb, 1))
  material.vertexColors = false
  // Petals hold their colour when wet; only leaves darken.
  const petal = smoothstep(0.16, 0.42, luminance(bare.rgb)).mul(0.42).add(1)
  material.colorNode = vec4(
    mix(vec3(luminance(bare.rgb)), bare.rgb, 1.22)
      .max(0)
      .mul(petal),
    bare.a,
  )
  // Height moves the streaks along, so the sprigs of one sprite are not all wet alike.
  const film = filmNoise(uv().mul(70).add(positionGeometry.y.mul(6)))
  material.roughnessNode = materialRoughness.mul(mix(float(1), float(0.3), film))
}

/** Soaked soil, with still water where the bed is near level. */
function underRain(material: MeshStandardNodeMaterial, relief: Texture, scale: number) {
  const hollow = mx_noise_float(vec3(positionGeometry.x, 0.5, positionGeometry.z).mul(1.7))
  const pool = smoothstep(0.1, 0.15, hollow).mul(smoothstep(0.955, 0.985, normalLocal.y))
  const bare = materialColor.mul(vec4(vertexColor().rgb, 1))
  material.vertexColors = false
  // Muddy water: little of the soil shows through it.
  const mud = bare.rgb.mul(0.25).add(vec3(0.016, 0.012, 0.008))
  material.colorNode = vec4(mix(bare.rgb, mud, pool), bare.a)
  material.roughnessNode = mix(materialRoughness, float(0.04), pool)
  material.aoNode = mix(materialAO, float(1), pool)
  const water = transformNormalToView(vec3(0, 1, 0)).normalize()
  material.normalNode = mix(normalMap(texture(relief), vec2(scale)), water, pool).normalize()
}

/**
 * Leaves keep the normal of their crown whichever face is seen. Three turns a back face's normal
 * around, which blackens half the cards of a plant; a lit leaf also glows through its back.
 */
function foliageNormal(relief: Texture, weather: Weather) {
  return Fn(() => {
    const base = transformNormalToView(normalLocal).normalize()
    const [px, py] = [positionView.dFdx(), positionView.dFdy()]
    const [ux, uy] = [uv().dFdx(), uv().dFdy()]
    const turn = ux.x.mul(uy.y).sub(ux.y.mul(uy.x)).sign()
    const tangent = px.mul(uy.y).sub(py.mul(ux.y)).mul(turn)
    const bitangent = py.mul(ux.x).sub(px.mul(uy.x)).mul(turn)
    const bump = texture(relief).xy.mul(2).sub(1).mul(RELIEF.plants)
    const size = tangent.length().max(bitangent.length()).max(1e-12)
    const drop = weather === 'rain' ? bump.mul(1.25).add(beads()) : bump
    return base.add(tangent.div(size).mul(drop.x)).add(bitangent.div(size).mul(drop.y)).normalize()
  })()
}

/** A slow gust across the garden with a quicker flutter; roots do not move. */
const windPosition = Fn((builder) => {
  const gust = sin(positionLocal.x.mul(0.55).add(positionLocal.z.mul(0.38)).add(time.mul(1.15)))
    .mul(0.6)
    .add(sin(positionLocal.x.mul(2.3).sub(positionLocal.z.mul(1.9)).add(time.mul(2.7))).mul(0.4))
  const flutter = sin(positionLocal.y.mul(9).add(positionLocal.x.mul(13)).add(time.mul(4.1)))
  const sway = attribute<'float'>('plantSway', 'float')
  const position = positionLocal
    .add(
      vec3(
        gust.mul(0.9).add(flutter.mul(0.18)),
        gust.abs().mul(-0.12),
        gust.mul(0.5).sub(flutter.mul(0.14)),
      ).mul(sway),
    )
    .toVar()
  // Temporal anti-aliasing reprojects from `positionPrevious`, which three does not derive from
  // `positionNode`; see the lawn's blades. The type for `needsPreviousData` is missing upstream.
  if ((builder as typeof builder & { needsPreviousData(): boolean }).needsPreviousData())
    positionPrevious.assign(position)
  return position
})

function mapsOf(set: MapSet): MapEntry {
  let entry = library.get(set)
  if (!entry) {
    entry = { state: 'pending', looks: new Map() }
    library.set(set, entry)
    // Headless builds (MCP, tests) have no image decoding and want geometry only.
    if (typeof document !== 'undefined' && typeof document.createElementNS === 'function')
      entry.maps = loadMaps(set)
  }
  return entry
}

/** Water darkens what it soaks and leaves it glossy; held in plain values, so exports keep it. */
const WET = {
  plants: { value: 0.62, roughness: 0.9 },
  seasons: { value: 0.62, roughness: 0.9 },
  mulch: { value: 0.5, roughness: 0.5 },
  soil: { value: 0.5, roughness: 0.5 },
} as const

function textured(set: MapSet, weather: Weather) {
  const entry = mapsOf(set)
  const made = entry.looks.get(weather)
  if (made) return made
  const plants = isAtlas(set)
  const material = new MeshStandardNodeMaterial({
    vertexColors: true,
    roughness: 1,
    metalness: 0,
    ...(plants ? { side: DoubleSide, alphaTest: 0.32 } : {}),
  })
  material.name = `planting-${set}${weather === 'none' ? '' : `-${weather}`}`
  entry.looks.set(weather, material)
  if (!entry.maps) return material
  if (entry.state === 'failed' && !plants) {
    plainGround(set, material)
    return material
  }
  const [map, relief, orm] = entry.maps
  material.map = map
  material.normalMap = relief
  material.normalScale = new Vector2(RELIEF[set], RELIEF[set])
  material.roughnessMap = orm
  material.aoMap = orm
  if (plants) {
    // The crown's own depth is already in the vertex colours.
    material.aoMapIntensity = 0.55
    material.normalNode = foliageNormal(relief, weather)
    material.positionNode = windPosition()
  }
  if (weather === 'rain') {
    material.color.setScalar(WET[set].value)
    material.roughness = WET[set].roughness
    if (plants) wetLeaves(material)
    else underRain(material, relief, RELIEF[set])
  } else if (weather === 'snow') {
    // No snow reaches a crown's dark interior.
    const open = smoothstep(0.02, 0.09, luminance(vertexColor().rgb))
    underSnow(material, plants ? snowCover(0.5, 0.95).mul(open) : snowCover(0.6, 0.85))
  }
  return material
}

export const plantMaterial = (atlas: PlantAtlas = 'plants', weather: Weather = 'none') =>
  textured(atlas, weather)
const overDepth = new WeakMap<Material, Material>()
/** The shaded plants over a pre-pass's depth, so they need not write it again. */
export function plantOverDepth(material: Material) {
  let twin = overDepth.get(material)
  if (!twin) {
    twin = material.clone()
    twin.name = `${material.name}-over-depth`
    twin.depthWrite = false
    overDepth.set(material, twin)
  }
  return twin
}

const depthOnly = new Map<PlantAtlas, MeshBasicNodeMaterial>()
/** The plants' depth alone, cut out by the atlas and moved by the same wind. */
export function plantDepthMaterial(atlas: PlantAtlas = 'plants') {
  let material = depthOnly.get(atlas)
  if (!material) {
    material = new MeshBasicNodeMaterial({ side: DoubleSide, alphaTest: 0.32, colorWrite: false })
    material.name = `planting-${atlas}-depth`
    material.map = mapsOf(atlas).maps?.[0] ?? null
    material.positionNode = windPosition()
    // Just behind the shaded pass, so a leaf always passes its own depth.
    material.polygonOffset = true
    material.polygonOffsetFactor = 1
    material.polygonOffsetUnits = 1
    depthOnly.set(atlas, material)
  }
  return material
}

export const bedGroundMaterial = (ground: 'mulch' | 'soil', weather: Weather = 'none') =>
  textured(ground, weather)

let snow: MeshStandardNodeMaterial | undefined
/** The clumps themselves, moving with the plants that carry them. */
export function snowMaterial() {
  if (!snow) {
    snow = new MeshStandardNodeMaterial({
      vertexColors: true,
      side: DoubleSide,
      roughness: 0.82,
      metalness: 0,
      alphaTest: 0.5,
    })
    snow.name = 'planting-snow'
    snow.positionNode = windPosition()
    // The rim breaks up like thawing snow instead of ending in a clean edge.
    const { broad, fine } = raggedNoise(positionGeometry, 34, 95)
    const ragged = broad.mul(0.34).add(fine.mul(0.2))
    snow.opacityNode = smoothstep(0.2, 0.4, float(0.95).sub(uv().x).add(ragged))
    const grain = grainNoise(positionGeometry, 45).mul(0.22)
    snow.normalNode = transformNormalToView(normalLocal.add(vec3(grain.x, 0, grain.y))).normalize()
  }
  return snow
}

const edgings = new Map<string, MeshStandardNodeMaterial>()
export function edgingMaterial(edging: 'steel' | 'stone', weather: Weather = 'none') {
  const key = `${edging}-${weather}`
  let material = edgings.get(key)
  if (!material) {
    const steel = edging === 'steel'
    const wet = weather === 'rain'
    material = new MeshStandardNodeMaterial({
      vertexColors: true,
      side: DoubleSide,
      roughness: (steel ? 0.5 : 0.9) * (wet ? 0.4 : 1),
      metalness: steel ? 0.55 : 0,
    })
    if (wet) material.color.setScalar(steel ? 0.8 : 0.6)
    if (weather === 'snow') underSnow(material, snowCover(0.6, 0.9))
    material.name = `planting-edging-${key}`
    edgings.set(key, material)
  }
  return material
}
