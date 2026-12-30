import {
  type Light,
  type Material,
  MeshStandardMaterial,
  type Object3D,
  type Scene,
  Vector4,
} from 'three'
import {
  abs,
  alphaT,
  anisotropy,
  anisotropyB,
  anisotropyT,
  bentNormalView,
  cameraPosition,
  cameraProjectionMatrix,
  clamp,
  clearcoatNormalView,
  clearcoatRoughness,
  diffuseColor,
  diffuseRoughness,
  dot,
  Fn,
  float,
  If,
  length,
  materialColor,
  materialEmissive,
  materialMetalness,
  materialOpacity,
  materialReference,
  materialRoughness,
  max,
  metalness,
  mix,
  normalize,
  normalView,
  normalViewGeometry,
  normalWorld,
  output,
  positionView,
  positionViewDirection,
  positionWorld,
  pow,
  roughness,
  select,
  smoothstep,
  specularColor,
  specularColorBlended,
  specularF90,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  EnvironmentNode,
  type LightsNode,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  type MeshStandardNodeMaterial,
  type Node,
  type NodeBuilder,
  NodeMaterial,
  PhysicalLightingModel,
  Renderer,
  MeshStandardNodeMaterial as StandardNodeMaterial,
} from 'three/webgpu'
import { cutByDepth } from '../cut-by-depth'
import { isHighlight } from '../editor-highlight'
import { SCENE_LAYER } from '../layers'
import { prepareSamplerPacks, tier4Slots } from '../material-sampler-pack'
import { applyStochasticFinish, stochasticFinish } from '../materials/surface-finish'
import {
  applyPackedPhysicalMasks,
  applyPomFinish,
  clearPomFinish,
  resolvePomHeight,
  shareMaterialSamplers,
} from '../pbr-pom'
import { applyRingDitherToMaterial, canApplyRingDither, type FadeTier } from '../ring-dither-fade'
import { installDaylightContextCompat } from '../three-internals'
import { frostedEmission } from './backlit-pane'
import { installCityWindows } from './city-windows'
import { EMITTER_ATTRIBUTE, emitterNode } from './emitter-table'
import {
  clearPaneRoomNode,
  mirrorRadianceNode,
  roomToneNode,
  tintedPaneRoomNode,
  uprightPane,
} from './facade-glass'
import { weatherHardSurface } from './hard-surface-weathering'
import { practicalIrradianceDelta } from './ies-profiles'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'
import { daylightUniforms, isDaylightRenderer } from './runtime'
import { computeMaterialSamplerBudget, isConstrainedSamplerBackend } from './sampler-budget'
import { isStainedGlassMaterial, stainedGlassEmission } from './stained-glass-transmittance'
import {
  tintedPaneUniform,
  ultraDistantCityWindows,
  ultraMicroTileNormal,
  ultraMicroTileRoughness,
} from './ultra-micro-tile'
import { physicalFeatureMask } from './variant-registry'

/**
 * The daylight look's material treatment, applied to every standard (PBR) material the daylight
 * renderer compiles — the viewer's own materials, item GLB materials (auto-converted by the
 * renderer) and baked artifacts alike, since they are created in many places:
 *
 * - albedo range: keep dark finishes distinct and leave highlight headroom on white surfaces;
 * - EON rough diffuse on matte surfaces (r187 `diffuseRoughness`);
 * - lamp shades and screens glow brighter at night (× the time-of-day lamp level);
 * - tuned glass: clear up close, more opaque and reflective with distance and grazing angle, and
 *   at night warm with the light of the room behind it;
 * - stained glass lit from behind by the sky and the sun (see `stainedGlassEmission`);
 * - unlit surfaces in the scene (pool water, guides) keep their authored display brightness: the
 *   metered exposure (up to ×4.6 at night) is for lit surfaces only.
 *
 * Installed once as a prototype hook (like three's own lighting-model extension points). It only
 * attaches for renderers flagged by the daylight atmosphere, so other canvases (item thumbnails)
 * keep their plain look, and every amount is a uniform: no recompiles when the look changes.
 */

type HookedMaterial = MeshStandardNodeMaterial & {
  isMeshPhysicalNodeMaterial?: boolean
  transparent: boolean
  /** How far an opening pane has closed to a mirror, while its shader is built. */
  mirrorFar?: Node<'float'>
}

/** Linear reflectance endpoints for the uniform-controlled base colour remap. */
const ALBEDO_LO = 0.0045
const ALBEDO_HI = 0.78

function hooked(material: HookedMaterial, builder: NodeBuilder): boolean {
  // Physical materials own their lighting model; glass and other transparent surfaces keep theirs.
  return (
    !material.isMeshPhysicalNodeMaterial &&
    !material.transparent &&
    isDaylightRenderer(builder.renderer)
  )
}

function matte(material: HookedMaterial): boolean {
  // The scalar multiplies roughnessMap.g. A gain of one says nothing about the finish.
  return (
    !material.roughnessMap && (material.metalness ?? 0) < 0.2 && (material.roughness ?? 1) >= 0.55
  )
}

// A quad can straddle identical phases of a fine grating and report no
// variance. Fade unresolved relief by its footprint, independently of phase.
function reliefFootprint() {
  return max(positionView.dFdx().length(), positionView.dFdy().length())
}

// A single transform uniform and derivative pair serve both the normal and roughness paths.
const footprints = new WeakMap<NodeBuilder, Node<'float'>>()
function texelFootprint(material: HookedMaterial, builder: NodeBuilder) {
  const cached = footprints.get(builder)
  if (cached) return cached
  const slot = material.normalMap ? 'normalMap' : material.roughnessMap ? 'roughnessMap' : 'map'
  const map = material[slot]
  if (!map || !builder.geometry.hasAttribute(map.channel ? `uv${map.channel}` : 'uv')) return
  // Texels/pixel from the continuous UVs. Never differentiate a wrapped or
  // parallax-displaced lookup. Only the linear part of the transform matters.
  const linear = new Vector4()
  const scale = uniform(linear).onObjectUpdate(({ material: active }) => {
    const m = active as HookedMaterial
    const source = m[slot]
    if (!source?.image) return linear.setScalar(0)
    if (source.matrixAutoUpdate) source.updateMatrix()
    const e = source.matrix.elements
    const { width, height } = source.image as { width: number; height: number }
    if (!(width > 0 && height > 0)) return linear.setScalar(0)
    return linear.set(e[0] * width, e[3] * width, e[1] * height, e[4] * height)
  })
  const coord = uv(map.channel)
  const texels = (d: Node<'vec2'>) => vec2(dot(scale.xy, d), dot(scale.zw, d)).length()
  const footprint = max(texels(coord.dFdx()), texels(coord.dFdy())).toVar()
  footprints.set(builder, footprint)
  return footprint
}

/**
 * Roughness that keeps a highlight from flickering, in GGX alpha² (perceptual roughness to the
 * fourth). `turn` is how far the shaded normal turns over a pixel, squared, `bend` the part of it
 * that the mesh makes and not its normal map, and `widened` is `authored` plus r187's own bend term.
 * `integrated` finishes already hold the variance of their relief: for them it is a floor.
 *
 * Both terms count the bend, which makes satin of a polished tap whose pipe is seven pixels wide. A
 * metal takes only a trace of it and leaves the rest to TRAA, until the pipe is under about five
 * pixels wide. At two and a half it has the whole filter back.
 */
export function antialiasedRoughness(
  {
    authored,
    widened,
    turn,
    bend,
    grazing,
    metal,
  }: Record<'authored' | 'widened' | 'turn' | 'bend' | 'grazing' | 'metal', Node<'float'>>,
  integrated: boolean,
): Node<'float'> {
  const variance = (squared: Node<'float'>) => squared.mul(grazing.mul(0.2).add(0.25)).min(0.18)
  const spread = (rough: Node<'float'>, by: Node<'float'>) => {
    const alpha2 = rough.pow2().pow2()
    return integrated ? alpha2.max(by) : alpha2.add(by).min(1)
  }
  const broad = spread(widened, variance(turn)).sqrt().sqrt()
  const polished = spread(authored.max(0.045), variance(turn.sub(bend).max(0)))
    .add(bend.mul(0.02))
    .sqrt()
    .sqrt()
  return mix(broad, broad.min(polished), smoothstep(0.15, 0.7, bend).oneMinus().mul(metal))
}

function filterSpecular(material: HookedMaterial, builder: NodeBuilder) {
  const turned = (normal: Node<'vec3'>) => {
    const dx = normal.dFdx()
    const dy = normal.dFdy()
    return dx.dot(dx).add(dy.dot(dy))
  }
  // Use the geometric angle so unresolved normal-map oscillations cannot
  // switch the filter itself on and off as a camera moves across a slat.
  const facing = abs(dot(normalViewGeometry, positionViewDirection))
  const grazing = smoothstep(0.08, 0.48, facing).oneMinus()
  let filtered = antialiasedRoughness(
    {
      authored: float((material.roughnessNode ?? materialRoughness) as Node<'float'>),
      widened: roughness,
      turn: turned(normalWorld),
      bend: turned(normalViewGeometry),
      grazing,
      metal: metalness,
    },
    !!material.roughnessNode,
  )
  const footprint = texelFootprint(material, builder)
  if (footprint) {
    filtered = filtered.max(smoothstep(1, 8, footprint).mul(grazing.mul(0.15).add(0.34)))
  }
  // Flat, untextured metal has zero normal variance even when a pixel covers
  // several centimetres along the face. Keep resolved and head-on metal sharp.
  const unresolved = smoothstep(0.008, 0.042, reliefFootprint())
  // Confine Fresnel attenuation to the last ten degrees. Extending it to
  // resolved slat faces increases contrast against a reflected key.
  const sliver = unresolved.mul(smoothstep(0.08, 0.17, facing).oneMinus()).mul(metalness)
  filtered = filtered.max(sliver.mul(0.12))
  // Broadening alone can move a hot key onto a neighbouring subpixel face.
  // Limit both endpoints of the Fresnel lobe on unresolved polished metal.
  const gain = sliver
    .mul(smoothstep(0.15, 0.55, roughness).oneMinus())
    .mul(0.35)
    .oneMinus()
  specularColorBlended.assign(specularColorBlended.rgb.mul(gain))
  specularF90.mulAssign(gain)
  if (material.normalNode && !material.normalMap) {
    filtered = filtered.max(smoothstep(0.006, 0.027, reliefFootprint()).mul(0.37))
  }
  roughness.assign(filtered)
}

function surroundingWalls(material: HookedMaterial) {
  return !material.isMeshPhysicalNodeMaterial && material.name === 'surrounding-massing-walls'
}

function emitter(material: HookedMaterial): boolean {
  return (
    !material.emissiveNode &&
    !isHighlight(material) &&
    !!material.emissive &&
    material.emissive.getHex() !== 0 &&
    material.emissiveIntensity > 0
  )
}

type GlassObject = { userData?: { slotId?: string; isOpeningGlass?: boolean } } | null | undefined

export type DaylightGlassKind = 'opening' | 'interior' | null

/**
 * Only architectural panes (openings and building envelopes flagged by
 * `syncOpeningGlassMaterials`) receive exterior window treatment (distance opacity ramp +
 * night-time warm window emissive glow).
 */
export function isOpeningGlassMaterial(material: HookedMaterial, _object?: GlassObject): boolean {
  if (
    !material.transparent ||
    material.isMeshPhysicalNodeMaterial ||
    (material as { isMeshPhysicalMaterial?: boolean }).isMeshPhysicalMaterial
  ) {
    return false
  }
  return material.userData.isOpeningGlass === true
}

/**
 * Whether a transparent glass material carries an intentional custom tint, opacity, frost, or
 * metallic mirror finish rather than the library's default sky-blue placeholder (`#87ceeb` / `#e0f2fe`).
 */
export function hasCustomGlassStyle(material: {
  userData?: Record<string, unknown>
  color?: { r: number; g: number; b: number }
  opacity?: number
  roughness?: number
  metalness?: number
}): boolean {
  if (material.userData?.daylightFrit) return false
  const c = material.color
  const lum = c ? 0.2126 * c.r + 0.7152 * c.g + 0.0722 * c.b : 1
  return (
    lum < 0.45 ||
    (material.opacity ?? 0.3) > 0.45 ||
    (material.roughness ?? 0.1) > 0.25 ||
    (material.metalness ?? 0) > 0.15
  )
}

/**
 * Structural shader-branch discriminator for WebGPU/Three program caching.
 * Because `installDaylightMaterialHooks()` injects temporary TSL nodes inside `setup()` /
 * `setupVariants()` / `setupEnvironment()`, materials that would otherwise share Three's base
 * `customProgramCacheKey()` (e.g. dielectric water vs interior vitrine glass) MUST stay in
 * separate shader programs.
 */
export function daylightMaterialProgramKey(material: HookedMaterial): string {
  const isPhysical = Boolean(
    material.isMeshPhysicalNodeMaterial ||
      (material as { isMeshPhysicalMaterial?: boolean }).isMeshPhysicalMaterial,
  )
  const isWater = material.userData?.isWaterReflector === true
  const kind = classifyDaylightGlass(material)
  const glassKind =
    kind === 'opening' ? 'o' : kind === 'interior' ? 'i' : material.transparent ? 't' : 's'
  const glassStyle = kind
    ? `${hasCustomGlassStyle(material) ? 'c' : 'd'}${(material.roughness ?? 0.1) <= 0.25 ? 's' : 'f'}`
    : ''
  const noRooms = material.userData?.noRooms === true ? '1' : '0'
  const matteFlag = !isPhysical && !material.transparent && matte(material) ? '1' : '0'
  const emitFlag = !material.transparent
    ? !isPhysical && isHighlight(material)
      ? 'h'
      : emitter(material)
        ? 'e'
        : surroundingWalls(material)
          ? 'c'
          : '0'
    : '0'
  const waterFlag = isWater ? '1' : '0'
  const physical = isPhysical ? `-p${physicalFeatureMask(material)}` : ''
  const tier = ringVariants.get(material)
  const ring = tier ? `|ring:${tier}` : ''
  const finish = stochasticFinish(material)
  const surface = finish ? `|surface:${finish.key}` : ''
  const stained = isStainedGlassMaterial(material) ? '|stained' : ''
  return `${glassKind}${glassStyle}-r${noRooms}-m${matteFlag}-e${emitFlag}-w${waterFlag}${physical}${ring}${surface}${stained}`
}

/**
 * Classify transparent standard glass in the daylight renderer:
 * - `'opening'`: architectural opening and envelope panes (gets façade distance reflectivity + night glow).
 * - `'interior'`: vitrines, glass furniture, partitions, windshields (clear physical glass,
 *   no exterior distance fogging and no exterior night window emissive glow).
 * - `null`: non-glass, reflective water, or `MeshPhysicalNodeMaterial` (owns its own shader/IOR).
 */
export function classifyDaylightGlass(
  material: HookedMaterial,
  _object?: GlassObject,
): DaylightGlassKind {
  if (
    !material.transparent ||
    material.isMeshPhysicalNodeMaterial ||
    (material as { isMeshPhysicalMaterial?: boolean }).isMeshPhysicalMaterial ||
    material.userData?.isWaterReflector === true
  ) {
    return null
  }
  if (isOpeningGlassMaterial(material)) return 'opening'
  if (material.userData.isGlass === true || /glass/i.test(material.name)) {
    return 'interior'
  }
  return null
}

/** A material alone cannot prove coverage of the entire aperture (gaps, cutouts, frost). */
export function glassCoverage(_view: unknown, _bounds: unknown, _style: unknown): null {
  return null
}

/** Distance (m) where exterior smooth opening glass begins transitioning toward mirror reflectivity. */
export const OPENING_GLASS_MIRROR_START_M = 22
/** Full mirror opacity: nearer than `INTERIOR_CULL_HULL_EXIT_M`, where a storey may stay empty. */
export const OPENING_GLASS_MIRROR_END_M = 38
/** Leave two metres beyond the mirror ramp before dropping the storey behind it. */
export const EXTERIOR_GLASS_CULL_HULL_ENTER_M = OPENING_GLASS_MIRROR_END_M + 2

/** 1 under a perspective camera, 0 under an orthographic one (projectionMatrix[3][3] is 0, then 1). */
function perspectiveGate() {
  return float(1).sub(
    (
      cameraProjectionMatrix as unknown as { element: (index: number) => ReturnType<typeof vec4> }
    ).element(3).w,
  )
}

/** How far the room behind pulls the pane's colour at the middle of the mirror transition. */
const ROOM_CUE_AMOUNT = 0.8

/** Exterior architectural opening glazing: distance/Fresnel reflection + mirror LOD + night room glow. */
function tunedOpeningGlassNodes(material: HookedMaterial) {
  const u = daylightUniforms
  const dist = length(cameraPosition.sub(positionWorld))
  const V = normalize(cameraPosition.sub(positionWorld))
  const N = normalWorld
  const smooth = (material.roughness ?? 0.1) <= 0.25
  const fresnel = pow(clamp(float(1).sub(abs(dot(N, V))), 0, 1), smooth ? 3.2 : 5)
  // /next trick: glass gets more opaque + reflective with distance and grazing angle, so façades
  // read as glazing from the street while interiors stay visible up close.
  const far = smoothstep(6, 30, dist)
  // The exterior storey gate follows this ramp without changing material or program state.
  // Gated on outside perspective views (`cameraOutside * isPerspective`) so indoor and ortho
  // views (including offscreen orthographic captures) never turn distant facade glass opaque.
  const ramp = smoothstep(OPENING_GLASS_MIRROR_START_M, OPENING_GLASS_MIRROR_END_M, dist)
  const mirrorFar = ramp.mul(u.cameraOutside).mul(perspectiveGate())
  const custom = hasCustomGlassStyle(material)
  if (smooth) {
    const upright = uprightPane(N)
    const tone = roomToneNode(V, N)
    // Weighted 4·t·(1 - t): nothing where the real room shows, nothing where the pane is a mirror.
    const roomCue = mix(
      vec3(1),
      tone,
      ramp
        .mul(float(1).sub(ramp))
        .mul(4 * ROOM_CUE_AMOUNT)
        .mul(u.cameraOutside)
        .mul(perspectiveGate())
        .mul(upright),
    )
    // At 0.992, ordinary alpha blending still transmits bright furnishings. Close
    // that last 0.8% in the two-metre buffer before the storey can disappear.
    const coverage = smoothstep(
      OPENING_GLASS_MIRROR_END_M,
      EXTERIOR_GLASS_CULL_HULL_ENTER_M,
      dist,
    ).mul(mirrorFar)
    const nearOp = custom
      ? clamp(clamp(materialOpacity, 0.05, 1).add(fresnel.mul(0.38)), 0, 0.88)
      : u.glassOpacity
          .add(far.mul(0.18).mul(u.cameraOutside))
          .add(fresnel.mul(mix(0.12, 0.55, u.cameraOutside)))
    const opacity = mix(nearOp, float(0.992), mirrorFar)
    const pane = { V, N, fresnel, nearOpacity: nearOp, opacity }
    // The sky and scene the pane really mirrors, at every distance.
    const mirror = mirrorRadianceNode(output.rgb)
    let radiance: Node<'vec3'>
    let coating: Node<'float'> = float(0)
    if (custom) {
      const packed = tintedPaneUniform()
      const map =
        material.metalnessMap &&
        (materialReference('metalnessMap', 'texture') as unknown as Node<'vec4'>)
      coating = map ? packed.x.mul(map.b) : packed.x
      radiance = mirror.add(tintedPaneRoomNode(pane, tone, packed.y.mul(upright)))
    } else {
      // Up close a dark coat keeps clear glass quiet over the room. It wears off with distance.
      const peak = max(output.r, max(output.g, output.b))
      const coated = output.rgb.mul(vec3(0.34, 0.58, 0.86)).div(peak.mul(1.6).add(1))
      // The room's light comes after the coating, on a display scale the night exposure cannot lift.
      radiance = mix(coated, mirror, mirrorFar).add(clearPaneRoomNode(pane, far))
    }
    return {
      colorNode: custom ? roomCue.mul(materialColor) : roomCue.mul(u.glassTint),
      ...(!custom && { emissiveNode: vec3(0) }),
      roughnessNode: float(0.025),
      mirrorFar,
      metalnessNode: mix(coating, float(0.64), mirrorFar),
      opacityNode: opacity,
      outputNode: material.outputNode ?? vec4(radiance, mix(output.a, 1, coverage)),
    }
  }
  // Rough glazing always carries an authored finish (hasCustomGlassStyle).
  const baseOp = clamp(materialOpacity, 0.05, 1)
  const nearFrostedOp = clamp(baseOp.add(fresnel.mul(0.24)), 0, 0.94)
  return {
    opacityNode: clamp(mix(nearFrostedOp, float(0.95), mirrorFar), 0, 0.95),
    emissiveNode: frostedEmission(material),
  }
}

/**
 * Interior / item glass (vitrines, glass tables, partitions, vehicle glazing):
 * neutralizes the library's `#87ceeb` placeholder tint and avoids exterior distance hazing,
 * back-face opacity blow-up, and exterior night-window emissive glow.
 */
function tunedInteriorGlassNodes(material: HookedMaterial) {
  const V = normalize(cameraPosition.sub(positionWorld))
  const N = normalWorld
  const fresnel = pow(float(1).sub(abs(dot(N, V))), 5)
  if (hasCustomGlassStyle(material)) {
    const baseOp = clamp(materialOpacity, 0.04, 1)
    return {
      opacityNode: clamp(baseOp.add(fresnel.mul(0.22)), 0, 0.92),
      ...((material.roughness ?? 0.1) > 0.25 && { emissiveNode: frostedEmission(material) }),
    }
  }
  return {
    colorNode: daylightUniforms.glassTint,
    roughnessNode: float(0.04),
    metalnessNode: float(0),
    opacityNode: clamp(float(0.06).add(fresnel.mul(0.32)), 0, 0.42),
  }
}

/**
 * Room-aware sky environment node: attenuates sky PMREM radiance, irradiance and clearcoat
 * by `skyEnclosure` (0 in blind rooms, `indoorEnv × skyVisibility` in daylit rooms, 1 outdoors)
 * without touching `getAO`, and optionally adds local indoor specular radiance to `radiance` only
 * (never `iblIrradiance`, avoiding diffuse double-counting).
 */
export class DaylightRoomEnvironmentNode extends EnvironmentNode {
  private readonly skyEnclosure: any
  private readonly localSpecular: any

  constructor(
    envNode: any,
    skyEnclosure: any,
    localSpecular: any = null,
    private readonly localClearcoat: any = localSpecular,
    private readonly localProbe: ((rad: any, clearcoat: any) => void) | null = null,
  ) {
    super(envNode)
    this.skyEnclosure = skyEnclosure
    this.localSpecular = localSpecular
  }

  override setup(builder: NodeBuilder) {
    const ctx = builder.context as any
    const prevRad = ctx.radiance
    // Three r187 exposes `iblIrradiance`; r188 (#35570) merges it into `irradiance`.
    const irrKey = ctx.iblIrradiance ? 'iblIrradiance' : 'irradiance'
    const prevIrr = ctx[irrKey]
    const lightingModel = ctx.lightingModel
    const prevClearcoat = lightingModel?.clearcoatRadiance

    if (this.envNode) {
      const skyRad = vec3(0).toVar()
      const skyIrr = prevIrr ? vec3(0).toVar() : null
      const skyClearcoat = prevClearcoat ? vec3(0).toVar() : null
      const sampleSky = () => {
        ctx.radiance = skyRad
        if (skyIrr) ctx[irrKey] = skyIrr
        if (skyClearcoat) lightingModel.clearcoatRadiance = skyClearcoat
        try {
          super.setup(builder)
        } finally {
          ctx.radiance = prevRad
          if (skyIrr) ctx[irrKey] = prevIrr
          if (skyClearcoat) lightingModel.clearcoatRadiance = prevClearcoat
        }
      }
      if (this.skyEnclosure) {
        If(this.skyEnclosure.greaterThan(0.001), sampleSky)
      } else {
        sampleSky()
      }
      if (this.skyEnclosure) {
        prevRad.addAssign(skyRad.mul(this.skyEnclosure))
        if (skyIrr) prevIrr.addAssign(skyIrr.mul(this.skyEnclosure))
        if (skyClearcoat) prevClearcoat.addAssign(skyClearcoat.mul(this.skyEnclosure))
      } else {
        prevRad.addAssign(skyRad)
        if (skyIrr) prevIrr.addAssign(skyIrr)
        if (skyClearcoat) prevClearcoat.addAssign(skyClearcoat)
      }
    }

    if (this.localProbe) {
      this.localProbe(prevRad, prevClearcoat)
    } else if (this.localSpecular) {
      prevRad.addAssign(this.localSpecular)
      if (prevClearcoat) prevClearcoat.addAssign(this.localClearcoat)
    }
    const lamps = ctx.getLampHighlight?.(builder)
    if (lamps) ctx.reflectedLight.directSpecular.addAssign(lamps)
    return null
  }
}

type SamplerPass = {
  renderer: Renderer
  object: Object3D
  material?: Material | null
  scene?: Scene
  lightsNode?: LightsNode
  environmentNode?: unknown
  context?: unknown
}

function globalSamplers(material: HookedMaterial, pass: SamplerPass) {
  const { renderer, object, scene } = pass
  const context = (pass.context ?? renderer.contextNode?.value ?? {}) as Record<string, unknown>
  const physical = material as MeshPhysicalNodeMaterial
  const daylight = isDaylightRenderer(renderer)
  const opening = daylight && isOpeningGlassMaterial(material)
  const roomSpecular = daylight && context.getRoomSpecular && !material.userData.noRooms && !opening
  const roomGI = context.getGI && !material.transparent
  // r187's physical lighting model shares one DFG LUT across the base and coat.
  let count = 1
  if (
    material.envMap ||
    material.envNode ||
    pass.environmentNode ||
    scene?.environment ||
    scene?.environmentNode
  )
    count++
  if (physical.useTransmission || physical.transmission > 0) count++ // viewport refraction
  if (context.getAO) count++ // includes bent normals in the same texture
  if (roomGI || roomSpecular || opening || context.getSkyEnclosure) {
    count += 2 // room-map atlas + unified index/levels/rooms/probe LUT
    if (roomSpecular) count++ // local PMREM array
    if (
      roomGI &&
      !material.userData.noRooms &&
      !(renderer.backend as { isWebGLBackend?: boolean }).isWebGLBackend
    )
      count++ // SH atlas
    if (opening) count++ // window glow
  }
  let hasAreaLight = false
  const countLight = (light: Light) => {
    if (light.castShadow && object.receiveShadow && renderer.shadowMap.enabled)
      count += renderer.shadowMap.transmitted ? 2 : 1
    if ('map' in light && light.map) count++
    if ('iesMap' in light && light.iesMap) count++
    if ('isRectAreaLight' in light) hasAreaLight = true
  }
  const lights = (material.lightsNode ?? pass.lightsNode)?.getLights()
  if (lights) {
    for (const light of lights) countLight(light)
  } else {
    scene?.traverseVisible((node) => {
      if ('isLight' in node) countLight(node as Light)
    })
  }
  return count + (hasAreaLight ? 2 : 0) // shared LTC tables
}

// A group costs one unit only when its TSL samples share a single TextureNode base.
// MaterialReference nodes for two ordinary map properties cost two even with the same UUID.
const samplerPriority = [
  'map',
  'normalMap',
  'roughnessMap',
  'anisotropyMap',
  'iridescenceThicknessMap',
  'clearcoatMap',
  'alphaMap',
  'aoMap',
  'metalnessMap',
  'pomHeight',
  'iridescenceMap',
  'clearcoatRoughnessMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'thicknessMap',
  'lightMap',
  'emissiveMap',
  'bumpMap',
  'clearcoatNormalMap',
  'specularColorMap',
  'specularIntensityMap',
  'transmissionMap',
  'diffuseRoughnessMap',
] as const
const ormSlots = new Set<string>(['aoMap', 'roughnessMap', 'metalnessMap', 'pomHeight'])
const physicalSlots = new Set<string>(tier4Slots)

function samplerPlan(material: HookedMaterial, pass: SamplerPass) {
  if (!isConstrainedSamplerBackend(pass.renderer)) return
  const height = resolvePomHeight(material)
  const physical = material as MeshPhysicalNodeMaterial
  const packs =
    pass.material === material &&
    material instanceof StandardNodeMaterial &&
    (height || physical.clearcoatMap)
      ? prepareSamplerPacks(material, height)
      : undefined
  const units = new Set<string>()
  const shed: string[] = []
  const budget = computeMaterialSamplerBudget(pass.renderer, globalSamplers(material, pass))
  for (const slot of samplerPriority) {
    if (!(slot === 'pomHeight' ? height : physical[slot])) continue
    const unit =
      packs?.ormh && ormSlots.has(slot)
        ? 'ormh'
        : packs?.tier4 && physicalSlots.has(slot)
          ? 'tier4'
          : slot
    if (units.has(unit)) continue
    if (units.size < budget) units.add(unit)
    else shed.push(slot)
  }
  const ormh = units.has('ormh')
  const tier4 = units.has('tier4')
  if (!ormh && !tier4 && !shed.length) return
  const layout = (ormh ? '|ormh' : '') + (tier4 ? '|t4' : '')
  const key = layout + (shed.length ? `|shed:${shed.join(',')}` : '')
  return { height, ormh, tier4, shed, key }
}

function samplerVariant(material: HookedMaterial, pass: SamplerPass) {
  const plan = samplerPlan(material, pass)
  if (!plan) return material
  // Leave the original on the NodeFrame for live uniform updates. Deferred MaterialNode
  // branches (including setupNormal) must see the selected slots after setup returns.
  const variant: HookedMaterial = Object.create(material)
  variant.userData = { ...material.userData }
  for (const slot of plan.shed) {
    if (slot !== 'pomHeight') Reflect.set(variant, slot, null)
  }
  if (plan.height && !plan.shed.includes('pomHeight')) {
    if (plan.ormh) variant.userData.__pomHeightChannel = 'a'
    applyPomFinish(variant, plan.height, material.userData.__pomScale, {
      keepGraphAtZero: true,
      packedTier4: plan.tier4,
    })
  } else {
    clearPomFinish(variant)
    if (plan.shed.includes('roughnessMap')) variant.roughnessNode = null
    if (plan.tier4 && variant instanceof MeshPhysicalNodeMaterial) applyPackedPhysicalMasks(variant)
  }
  return variant
}

const ringMeshes = new WeakMap<Object3D, FadeTier>()
const ringVariants = new WeakMap<Material, FadeTier>()
const ringDraws = {
  micro: new WeakMap<Material, Material>(),
  furniture: new WeakMap<Material, Material>(),
}

export function supportsRingFade(material: Material): boolean {
  // A custom key could bypass our discriminator. Leave such materials to their owner.
  return (
    ((material instanceof StandardNodeMaterial &&
      material.customProgramCacheKey === StandardNodeMaterial.prototype.customProgramCacheKey) ||
      (material instanceof MeshStandardMaterial &&
        material.customProgramCacheKey === MeshStandardMaterial.prototype.customProgramCacheKey)) &&
    canApplyRingDither(material)
  )
}

/** The culler owns membership. Only individually proven drawables may opt in. */
export function setRingFadeTier(object: Object3D, tier: FadeTier | null) {
  if (tier === null) ringMeshes.delete(object)
  else {
    // Walk can run without a daylight atmosphere.
    installDaylightMaterialHooks()
    ringMeshes.set(object, tier)
  }
}

function ringDrawMaterial(object: Object3D, material: Material): Material {
  const tier = ringMeshes.get(object)
  if (!tier || object.userData.slotId === 'glass' || !supportsRingFade(material)) return material
  let draw = ringDraws[tier].get(material)
  if (!draw) {
    // r187 caches both the RenderObject chain and NodeManager's program key by
    // material identity. A transparent proxy gives each tier a stable identity
    // while forwarding live properties, own keys and disposal to the source.
    // No writes to mesh.material, including when a wall shares the same preset.
    draw = new Proxy(material, {})
    ringDraws[tier].set(material, draw)
    ringVariants.set(draw, tier)
  }
  return draw
}

// Three asks for the material key *before* setup, once per renderer/material version.
// The dynamic RenderObject key additionally includes lights, context, environment and
// receiveShadow. Scope the draw inputs to that synchronous lookup (including nested passes).
let activePass: SamplerPass | undefined
function installSamplerKeyScope() {
  const renderObject = Renderer.prototype.renderObject
  Renderer.prototype.renderObject = function (
    object,
    scene,
    camera,
    geometry,
    material,
    group,
    lightsNode,
    clippingContext,
    passId,
  ) {
    const previous = activePass
    const draw = scene.overrideMaterial ? material : ringDrawMaterial(object, material)
    activePass = { renderer: this, object, scene, lightsNode, material: draw }
    try {
      return renderObject.call(
        this,
        object,
        scene,
        camera,
        geometry,
        draw,
        group,
        lightsNode,
        clippingContext,
        passId,
      )
    } finally {
      activePass = previous
    }
  }
}

function samplerKey(material: HookedMaterial) {
  return activePass?.material === material ? (samplerPlan(material, activePass)?.key ?? '') : ''
}

let installed = false

export function installDaylightMaterialHooks(): void {
  if (installed) return
  installed = true
  installSamplerKeyScope()
  const proto = StandardNodeMaterial.prototype as unknown as {
    customProgramCacheKey(this: HookedMaterial): string
    setup(this: HookedMaterial, builder: NodeBuilder): unknown
    setupEnvironment(this: HookedMaterial, builder: NodeBuilder): unknown
    setupDiffuseColor(this: HookedMaterial, builder: NodeBuilder): void
    setupNormal(this: HookedMaterial, builder: NodeBuilder): Node<'vec3'>
    setupVariants(this: HookedMaterial, builder: NodeBuilder): void
    setupLightingModel(this: HookedMaterial, builder: NodeBuilder): unknown
    setupLighting(this: HookedMaterial, builder: NodeBuilder): unknown
  }

  const baseCustomProgramCacheKey = proto.customProgramCacheKey
  proto.customProgramCacheKey = function () {
    return `${baseCustomProgramCacheKey.call(this)}|dl:${daylightMaterialProgramKey(this)}${samplerKey(this)}`
  }

  // Three.js WebGPURenderer queries `material.customProgramCacheKey()` on authored GLB
  // `MeshStandardMaterial`s before converting them into NodeMaterials (`RenderObject.js:811`).
  const stdProto = MeshStandardMaterial.prototype as unknown as {
    customProgramCacheKey(this: HookedMaterial): string
  }
  const baseStdCustomProgramCacheKey = stdProto.customProgramCacheKey
  if (baseStdCustomProgramCacheKey !== proto.customProgramCacheKey) {
    stdProto.customProgramCacheKey = function () {
      return `${baseStdCustomProgramCacheKey.call(this)}|dl:${daylightMaterialProgramKey(this)}${samplerKey(this)}`
    }
  }

  const setup = proto.setup
  proto.setup = function (builder) {
    shareMaterialSamplers(builder)
    const variant = samplerVariant(this, builder)
    const daylight = isDaylightRenderer(builder.renderer)
    const kind = daylight && classifyDaylightGlass(this, builder.object)
    const finish = daylight && stochasticFinish(this)
    // For auto-converted GLBs, builder.material still holds the draw identity.
    const tier = ringVariants.get(builder.material)
    if (!kind && !tier && !finish && variant === this) return setup.call(this, builder)
    const local: HookedMaterial = variant === this ? Object.create(this) : variant
    if (finish && (finish.mode === 'off' || builder.geometry.hasAttribute('uv')))
      applyStochasticFinish(local, finish)
    if (tier) applyRingDitherToMaterial(local, tier)
    if (kind)
      Object.assign(
        local,
        kind === 'opening' ? tunedOpeningGlassNodes(local) : tunedInteriorGlassNodes(local),
      )
    const source = builder.material
    const context = builder.context as { material: unknown }
    builder.material = local
    try {
      const result = setup.call(local, builder)
      context.material = local
      return result
    } finally {
      builder.material = source
    }
  }

  const setupEnvironment = proto.setupEnvironment
  proto.setupEnvironment = function (builder) {
    if (!isDaylightRenderer(builder.renderer)) return setupEnvironment.call(this, builder)
    const ctx = builder.context as any
    // r187 feeds this visibility into AONode after setupEnvironment. AO intensities above
    // one can make N·V + AO negative before the fractional power. PhysicalLightingModel
    // applies Lagarde once to combined sky + room specular, so leave radiance unscaled here.
    if (!this.transparent && ctx.ambientOcclusion) {
      ctx.ambientOcclusion = ctx.ambientOcclusion.clamp()
    }
    const skyEnclosure = ctx.getSkyEnclosure?.(builder) ?? null
    const localSpecular = ctx.getRoomSpecular?.(builder) ?? null
    if (!skyEnclosure && !localSpecular) {
      return setupEnvironment.call(this, builder)
    }
    const baseEnv = setupEnvironment.call(this, builder) as EnvironmentNode | null
    const rawEnvNode = baseEnv
      ? (baseEnv as any).envNode
      : ((builder as any).environmentNode ?? null)
    if (!rawEnvNode && !localSpecular) return baseEnv
    if (!localSpecular) return new DaylightRoomEnvironmentNode(rawEnvNode, skyEnclosure)
    if (ctx.roomProbesEnabled === false)
      return new DaylightRoomEnvironmentNode(rawEnvNode, skyEnclosure, localSpecular)
    const probes = roomProbeBindings(builder.renderer)
    const room = ctx.getProbeRoom?.(builder) ?? daylightRooms.probeRoomNode()
    const outsideMask = ctx.getOutsideMask?.(builder) ?? daylightRooms.exteriorMaskNode(room)
    const indoor = outsideMask.equal(0)
    return new DaylightRoomEnvironmentNode(
      rawEnvNode,
      skyEnclosure,
      null,
      null,
      (rad, clearcoat) => {
        const coat = this.isMeshPhysicalNodeMaterial ? clearcoat : null
        daylightRooms.acrossStoreys(room, (at, share) => {
          const local = vec3(0).toVar()
          const localCoat = coat && vec3(0).toVar()
          probes.addRadiance(
            at,
            indoor,
            localSpecular,
            local,
            localCoat,
            // Match r187 EnvironmentNode's anisotropic sky reflection in the local probe.
            this.isMeshPhysicalNodeMaterial && (this as MeshPhysicalNodeMaterial).useAnisotropy
              ? bentNormalView
              : normalView,
            roughness,
            clearcoatNormalView,
            clearcoatRoughness,
          )
          rad.addAssign(local.mul(share))
          coat?.addAssign(localCoat!.mul(share))
        })
      },
    )
  }

  const setupDiffuseColor = proto.setupDiffuseColor
  proto.setupDiffuseColor = function (builder) {
    cutByDepth(this, builder, () => setupDiffuseColor.call(this, builder))
    if (!hooked(this, builder)) return
    const rgb = diffuseColor.rgb
    // The range is for paint. A metal's colour is its F0, up to 0.98, and it keeps all of it.
    // `metalness` is not assigned yet.
    const metal = float((this.metalnessNode ?? materialMetalness) as Node<'float'>)
    const clamped = mix(rgb.mul(ALBEDO_HI - ALBEDO_LO).add(ALBEDO_LO), rgb, metal)
    diffuseColor.assign(vec4(mix(rgb, clamped, daylightUniforms.albedoClamp), diffuseColor.a))
  }

  const setupNormal = proto.setupNormal
  proto.setupNormal = function (builder) {
    let n = setupNormal.call(this, builder)
    if (this.transparent || !isDaylightRenderer(builder.renderer)) return n
    if (this.userData.completeNormal) return n // Not relief on the mesh: nothing to fade into.
    if (this.normalNode || this.normalMap) {
      // normalView is the sided geometric normal here. A coarse map can still carry relief far off.
      const footprint = this.normalMap && texelFootprint(this, builder)
      const fade = footprint
        ? smoothstep(5, 28, footprint)
        : smoothstep(0.006, 0.026, reliefFootprint())
      n = normalize(mix(n, normalView, fade))
    }
    if (
      !this.isMeshPhysicalNodeMaterial &&
      !this.userData?.isGlass &&
      !this.userData?.isWaterReflector
    ) {
      n = ultraMicroTileNormal(n)
    }
    return n
  }

  const setupVariants = proto.setupVariants
  proto.setupVariants = function (builder) {
    const weather = isDaylightRenderer(builder.renderer) && weatherHardSurface(this, builder)
    setupVariants.call(this, builder)
    if (!isDaylightRenderer(builder.renderer)) return
    if (!this.transparent) {
      filterSpecular(this, builder)
      if (
        !this.isMeshPhysicalNodeMaterial &&
        !this.userData?.isGlass &&
        !this.userData?.isWaterReflector
      ) {
        roughness.assign(ultraMicroTileRoughness(roughness))
      }
    }
    if (weather) weather()
    if (hooked(this, builder) && matte(this)) diffuseRoughness.assign(daylightUniforms.eon)
    // Exterior architectural panes get a neutral low-E reflection coat without dulling interiors.
    if (
      classifyDaylightGlass(this, (builder as any).object) === 'opening' &&
      (this.roughness ?? 0.1) <= 0.25
    ) {
      const mirrorF0 = mix(vec3(0.36, 0.44, 0.54), diffuseColor.rgb, 0.35)
      specularColor.assign(vec3(0.1))
      specularColorBlended.assign(mix(vec3(0.1), mirrorF0, metalness))
      // r187 mirrors the sky in a metal with `diffuseColor` for F0, here the pane's dark tint.
      // `diffuseContribution` holds the diffuse share by now, so the coat can take its place.
      if (this.mirrorFar)
        diffuseColor.assign(vec4(mix(diffuseColor.rgb, mirrorF0, this.mirrorFar), diffuseColor.a))
    }
  }

  const physical = MeshPhysicalNodeMaterial.prototype
  const setupPhysicalVariants = physical.setupVariants
  physical.setupVariants = function (builder) {
    if (!this.useAnisotropy || !isDaylightRenderer(builder.renderer))
      return setupPhysicalVariants.call(this, builder)

    // r187 builds a UV derivative frame before our degeneracy guard. Skip
    // that branch when neither basis input exists, without mutating a shared
    // physical material or disabling any of its other lighting features.
    const missingBasis =
      !builder.geometry.hasAttribute('uv') &&
      (this.anisotropyMap !== null || !builder.geometry.hasAttribute('tangent'))
    const variants = missingBasis ? Object.create(this, { useAnisotropy: { value: false } }) : this
    setupPhysicalVariants.call(variants, builder)
    const n = normalView
    const isotropic = () => {
      // Equal roughnesses still need a full GGX basis.
      anisotropy.assign(0)
      alphaT.assign(roughness.pow2())
      const axis = select(abs(n.z).lessThan(0.9), vec3(0, 0, 1), vec3(0, 1, 0))
      anisotropyT.assign(normalize(axis.cross(n)))
      anisotropyB.assign(n.cross(anisotropyT))
    }
    if (missingBasis) return isotropic()
    const t = anisotropyT.sub(n.mul(dot(n, anisotropyT))).toVar()
    const b = n.cross(t).toVar()
    const handedness = dot(b, anisotropyB).toVar()
    If(abs(handedness).greaterThan(1e-6), () => {
      anisotropyT.assign(normalize(t))
      anisotropyB.assign(normalize(b).mul(handedness.sign()))
    }).Else(isotropic)
  }

  const setupLightingModel = proto.setupLightingModel
  proto.setupLightingModel = function (builder) {
    if (!hooked(this, builder) || !matte(this)) return setupLightingModel.call(this, builder)
    // The eighth flag enables EON rough diffuse (fed by `diffuseRoughness` above).
    return new PhysicalLightingModel(false, false, false, false, false, false, false, true)
  }

  // Install r188 getAO / getGI / setupObserver bridge on the common NodeMaterial prototype
  // so Lambert, Basic, Standard and Physical materials all inherit it consistently.
  installDaylightContextCompat(
    NodeMaterial.prototype as unknown as Parameters<typeof installDaylightContextCompat>[0],
  )

  const baseLighting = proto.setupLighting
  function setupLighting(this: HookedMaterial, builder: NodeBuilder) {
    const ctx = builder.context as {
      getProbeRoom?: (builder: NodeBuilder) => Node<'int'> | null
      getGI?: (input: Node<'vec3'> | null, builder: NodeBuilder) => Node<'vec3'> | null
    }
    const gi = ctx.getGI
    const room =
      !this.transparent && isDaylightRenderer(builder.renderer) && gi && ctx.getProbeRoom?.(builder)
    if (!room || !gi) return baseLighting.call(this, builder)
    // Constrained devices and complex physical/POM graphs retain every map.
    // The branch depends only on the backend and material, never on a fixture.
    const analytic =
      (builder.renderer.backend as { isWebGLBackend?: boolean }).isWebGLBackend === true ||
      isConstrainedSamplerBackend(builder.renderer) ||
      !!this.isMeshPhysicalNodeMaterial ||
      !!resolvePomHeight(this)
    ctx.getGI = (input, pass) => {
      const base = gi(input, pass)
      const fixtures = Fn(() => {
        const light = vec3(0).toVar()
        daylightRooms.acrossStoreys(room, (at, share) => {
          light.addAssign(
            practicalIrradianceDelta(daylightRooms, builder.renderer, at, analytic).mul(share),
          )
        })
        return light
      })()
      return base?.add(fixtures).max(0) ?? null
    }
    try {
      return baseLighting.call(this, builder)
    } finally {
      ctx.getGI = gi
    }
  }
  proto.setupLighting = function (builder) {
    // Build-time only: the emission joins this compile without touching the material.
    const backlit =
      isDaylightRenderer(builder.renderer) &&
      isStainedGlassMaterial(this) &&
      stainedGlassEmission(this, daylightRooms)
    const emitting = (node: Node<'vec3' | 'color'>) => {
      const own = this.emissiveNode
      this.emissiveNode = backlit ? (node as Node<'vec3'>).add(backlit) : node
      try {
        return setupLighting.call(this, builder)
      } finally {
        this.emissiveNode = own
      }
    }
    const lit = () =>
      backlit
        ? emitting((this.emissiveNode ?? materialEmissive) as Node<'vec3'>)
        : setupLighting.call(this, builder)
    // Editor highlights: the tint keeps its on-screen strength whatever the exposure.
    if (hooked(this, builder) && !this.emissiveNode && isHighlight(this))
      return emitting(materialEmissive.mul(daylightUniforms.emitterExpInv))
    if (!isDaylightRenderer(builder.renderer) || this.transparent) return lit()
    if (!emitter(this)) {
      if (!this.emissiveNode && surroundingWalls(this)) return emitting(ultraDistantCityWindows())
      return lit()
    }
    // Ordinary glowing surfaces (screens and signs) are brighter at night, kept
    // out of the night exposure lift.
    const u = daylightUniforms
    const ordinary = this.isMeshPhysicalNodeMaterial
      ? materialEmissive
      : materialEmissive.mul(float(1).add(u.lampLevel.mul(u.emissiveBoost).mul(u.glowComp)))
    return emitting(
      emitterNode(ordinary, builder.geometry?.hasAttribute(EMITTER_ATTRIBUTE) === true),
    )
  }
  installCityWindows()

  // Unlit scene surfaces: undo the metered exposure (zones and editor overlays are compensated in
  // the post-processing, on their own layers; the sky capture is radiance and keeps it).
  const basic = MeshBasicNodeMaterial.prototype as unknown as {
    setupLighting(this: MeshBasicNodeMaterial, builder: NodeBuilder): any
  }
  const setupBasicLighting = basic.setupLighting
  basic.setupLighting = function (builder) {
    const light = setupBasicLighting.call(this, builder)
    const object = (builder as any).object as { layers?: { isEnabled(layer: number): boolean } }
    if (
      !isDaylightRenderer(builder.renderer) ||
      this.userData.daylightSky === true ||
      !object?.layers?.isEnabled(SCENE_LAYER)
    )
      return light
    return light.mul(daylightUniforms.emitterExpInv)
  }

  // As the methods of a class are. `NodeMaterial.copy` gives a clone every property it can list as
  // one of its own, and with those Three gives it a program key, and a build, apart from the original.
  // Only mark the hooks we installed so unrelated prototype properties (e.g. non-configurable extensions) stay untouched.
  const installedHooks: [object, readonly string[]][] = [
    [
      proto,
      [
        'customProgramCacheKey',
        'setup',
        'setupEnvironment',
        'setupDiffuseColor',
        'setupNormal',
        'setupVariants',
        'setupLightingModel',
        'setupLighting',
      ],
    ],
    [stdProto, ['customProgramCacheKey']],
    [physical, ['setupVariants']],
    [basic, ['setupLighting']],
  ]
  for (const [patched, methods] of installedHooks)
    for (const method of methods)
      if (Object.hasOwn(patched, method))
        Object.defineProperty(patched, method, { enumerable: false })
}
