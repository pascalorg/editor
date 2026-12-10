import { MeshStandardMaterial } from 'three'
import {
  abs,
  alphaT,
  anisotropy,
  anisotropyB,
  anisotropyT,
  cameraPosition,
  clamp,
  clearcoatNormalView,
  clearcoatRoughness,
  diffuseColor,
  diffuseRoughness,
  dot,
  float,
  hash,
  If,
  length,
  materialEmissive,
  materialOpacity,
  max,
  mix,
  normalize,
  normalView,
  normalWorld,
  positionWorld,
  pow,
  roughness,
  select,
  smoothstep,
  specularColor,
  specularColorBlended,
  vec3,
  vec4,
} from 'three/tsl'
import {
  EnvironmentNode,
  MeshBasicNodeMaterial,
  MeshPhysicalNodeMaterial,
  type MeshStandardNodeMaterial,
  type NodeBuilder,
  PhysicalLightingModel,
  MeshStandardNodeMaterial as StandardNodeMaterial,
} from 'three/webgpu'
import { isHighlight } from '../editor-highlight'
import { SCENE_LAYER } from '../layers'
import { roomProbeBindings } from './room-pmrem'
import { daylightRooms } from './rooms'
import { daylightUniforms, isDaylightRenderer } from './runtime'

/**
 * The daylight look's material treatment, applied to every standard (PBR) material the daylight
 * renderer compiles — the viewer's own materials, item GLB materials (auto-converted by the
 * renderer) and baked artifacts alike, since they are created in many places:
 *
 * - albedo range: base colour remapped into sRGB 40–243 (no black holes, no pure whites);
 * - EON rough diffuse on matte surfaces (r187 `diffuseRoughness`);
 * - lamp shades and screens glow brighter at night (× the time-of-day lamp level);
 * - tuned glass: clear up close, more opaque and reflective with distance and grazing angle, and
 *   at night warm with the light of the room behind it;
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
}

/** sRGB 40 / 243 in linear: lo + c·(hi − lo). */
const ALBEDO_LO = 0.0212
const ALBEDO_HI = 0.896

function hooked(material: HookedMaterial, builder: NodeBuilder): boolean {
  // Physical materials own their lighting model; glass and other transparent surfaces keep theirs.
  return (
    !material.isMeshPhysicalNodeMaterial &&
    !material.transparent &&
    isDaylightRenderer(builder.renderer)
  )
}

function matte(material: HookedMaterial): boolean {
  return (material.metalness ?? 0) < 0.2 && (material.roughness ?? 1) >= 0.55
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
 * Only architectural opening panes (`window` / `door` roots cloned and flagged by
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
  color?: { r: number; g: number; b: number }
  opacity?: number
  roughness?: number
  metalness?: number
}): boolean {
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
  let glassKind = 's'
  let glassStyle = ''
  if (material.transparent) {
    if (!isPhysical && !isWater && isOpeningGlassMaterial(material)) {
      glassKind = 'o'
      glassStyle = `${hasCustomGlassStyle(material) ? 'c' : 'd'}${(material.roughness ?? 0.1) <= 0.25 ? 's' : 'f'}`
    } else if (
      !isPhysical &&
      !isWater &&
      (material.userData?.isGlass === true || /glass/i.test(material.name))
    ) {
      glassKind = 'i'
      glassStyle = `${hasCustomGlassStyle(material) ? 'c' : 'd'}${(material.roughness ?? 0.1) <= 0.25 ? 's' : 'f'}`
    } else {
      glassKind = 't'
    }
  }
  const noRooms = material.userData?.noRooms === true ? '1' : '0'
  const matteFlag = !isPhysical && !material.transparent && matte(material) ? '1' : '0'
  const emitFlag =
    !isPhysical && !material.transparent
      ? isHighlight(material)
        ? 'h'
        : emitter(material)
          ? 'e'
          : '0'
      : '0'
  const waterFlag = isWater ? '1' : '0'
  return `${glassKind}${glassStyle}-r${noRooms}-m${matteFlag}-e${emitFlag}-w${waterFlag}`
}

/**
 * Classify transparent standard glass in the daylight renderer:
 * - `'opening'`: architectural window/door panes (gets façade distance reflectivity + night glow).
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

/** Exterior architectural opening glazing: distance/Fresnel reflection + night room glow. */
function tunedOpeningGlassNodes(material: HookedMaterial) {
  const u = daylightUniforms
  const V = normalize(cameraPosition.sub(positionWorld))
  const N = normalWorld
  const smooth = (material.roughness ?? 0.1) <= 0.25
  const fresnel = pow(float(1).sub(abs(dot(N, V))), smooth ? 3.2 : 5)
  // /next trick: glass gets more opaque + reflective with distance and grazing angle, so façades
  // read as glazing from the street while interiors stay visible up close.
  const far = smoothstep(6, 30, length(cameraPosition.sub(positionWorld)))
  // Night: warm radiance from the lit room behind the pane (strongest from outside / far away).
  const behind = daylightRooms.roomAtNode(positionWorld.sub(N.mul(0.35)))
  const front = daylightRooms.roomAtNode(positionWorld.add(N.mul(0.35)))
  const room = max(behind as any, front as any)
  // Pane tint = the room's actual lamp colour (18% towards white), dark when its lamps are off.
  const lampRad = daylightRooms.roomGlowNode(room)
  const tint = mix(lampRad, vec3(lampRad.dot(vec3(0.33))), 0.18)
  // Per-room variation, like a game city: not every window equally bright.
  const variation = mix(0.55, 1.0, hash(float(room).add(7.13)))
  const strength = u.windowGlow
    .mul(u.glowComp)
    .mul(float(1).add(u.windowEmit.mul(1.8)))
    .mul(variation)
    .mul(mix(1.0, 0.35, fresnel))
    .mul(mix(0.25, 1.0, u.cameraOutside))
    .mul(mix(0.4, 1, far))
  if (hasCustomGlassStyle(material)) {
    const baseOp = clamp(materialOpacity, 0.05, 1)
    if (smooth) {
      return {
        roughnessNode: float(0.025),
        opacityNode: clamp(baseOp.add(fresnel.mul(0.38)), 0, 0.88),
      }
    }
    return {
      opacityNode: clamp(baseOp.add(fresnel.mul(0.24)), 0, 0.94),
    }
  }
  if (smooth) {
    return {
      colorNode: u.glassTint,
      roughnessNode: float(0.025),
      metalnessNode: float(0),
      opacityNode: clamp(u.glassOpacity.add(far.mul(0.18)).add(fresnel.mul(0.55)), 0, 0.94),
      emissiveNode: tint.mul(strength).mul(0.9),
    }
  }
  return {
    colorNode: u.glassTint,
    roughnessNode: float(0.04),
    metalnessNode: float(0),
    opacityNode: clamp(u.glassOpacity.add(far.mul(0.18)).add(fresnel.mul(0.7)), 0, 0.72),
    emissiveNode: tint.mul(strength).mul(0.9),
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
  private readonly specularBoost: number

  constructor(
    envNode: any,
    skyEnclosure: any,
    localSpecular: any = null,
    specularBoost = 1,
    private readonly localClearcoat: any = localSpecular,
    private readonly localProbe: ((rad: any, clearcoat: any) => void) | null = null,
  ) {
    super(envNode)
    this.skyEnclosure = skyEnclosure
    this.localSpecular = localSpecular
    this.specularBoost = specularBoost
  }

  override setup(builder: NodeBuilder) {
    const ctx = builder.context as any
    const prevRad = ctx.radiance
    const prevIrr = ctx.iblIrradiance
    const lightingModel = ctx.lightingModel
    const prevClearcoat = lightingModel?.clearcoatRadiance

    if (this.envNode) {
      const skyRad = vec3(0).toVar()
      const skyIrr = vec3(0).toVar()
      const skyClearcoat = prevClearcoat ? vec3(0).toVar() : null
      const sampleSky = () => {
        ctx.radiance = skyRad
        ctx.iblIrradiance = skyIrr
        if (skyClearcoat) lightingModel.clearcoatRadiance = skyClearcoat
        try {
          super.setup(builder)
        } finally {
          ctx.radiance = prevRad
          ctx.iblIrradiance = prevIrr
          if (skyClearcoat) lightingModel.clearcoatRadiance = prevClearcoat
        }
      }
      if (this.skyEnclosure) {
        If(this.skyEnclosure.greaterThan(0.001), sampleSky)
      } else {
        sampleSky()
      }
      const boost = this.specularBoost !== 1 ? float(this.specularBoost) : null
      const boostedRad = boost ? skyRad.mul(boost) : skyRad
      const boostedClearcoat = skyClearcoat && boost ? skyClearcoat.mul(boost) : skyClearcoat
      if (this.skyEnclosure) {
        prevRad.addAssign(boostedRad.mul(this.skyEnclosure))
        prevIrr.addAssign(skyIrr.mul(this.skyEnclosure))
        if (boostedClearcoat) prevClearcoat.addAssign(boostedClearcoat.mul(this.skyEnclosure))
      } else {
        prevRad.addAssign(boostedRad)
        prevIrr.addAssign(skyIrr)
        if (boostedClearcoat) prevClearcoat.addAssign(boostedClearcoat)
      }
    }

    if (this.localProbe) {
      this.localProbe(prevRad, prevClearcoat)
    } else if (this.localSpecular) {
      prevRad.addAssign(this.localSpecular)
      if (prevClearcoat) prevClearcoat.addAssign(this.localClearcoat)
    }
    return null
  }
}

let installed = false

export function installDaylightMaterialHooks(): void {
  if (installed) return
  installed = true
  const proto = StandardNodeMaterial.prototype as unknown as {
    customProgramCacheKey(this: HookedMaterial): string
    setup(this: HookedMaterial, builder: NodeBuilder): unknown
    setupEnvironment(this: HookedMaterial, builder: NodeBuilder): unknown
    setupDiffuseColor(this: HookedMaterial, builder: NodeBuilder): void
    setupVariants(this: HookedMaterial, builder: NodeBuilder): void
    setupLightingModel(this: HookedMaterial, builder: NodeBuilder): unknown
    setupLighting(this: HookedMaterial, builder: NodeBuilder): unknown
  }

  const baseCustomProgramCacheKey = proto.customProgramCacheKey
  proto.customProgramCacheKey = function () {
    return `${baseCustomProgramCacheKey.call(this)}|dl:${daylightMaterialProgramKey(this)}`
  }

  // Three.js WebGPURenderer queries `material.customProgramCacheKey()` on authored GLB
  // `MeshStandardMaterial`s before converting them into NodeMaterials (`RenderObject.js:811`).
  const stdProto = MeshStandardMaterial.prototype as unknown as {
    customProgramCacheKey(this: HookedMaterial): string
  }
  const baseStdCustomProgramCacheKey = stdProto.customProgramCacheKey
  if (baseStdCustomProgramCacheKey !== proto.customProgramCacheKey) {
    stdProto.customProgramCacheKey = function () {
      return `${baseStdCustomProgramCacheKey.call(this)}|dl:${daylightMaterialProgramKey(this)}`
    }
  }

  const setup = proto.setup
  proto.setup = function (builder) {
    if (!isDaylightRenderer(builder.renderer)) return setup.call(this, builder)
    const kind = classifyDaylightGlass(this, (builder as any).object)
    if (!kind) return setup.call(this, builder)
    // Build-time only: the tuned glass joins this compile without touching the material.
    const own = this as unknown as Record<string, unknown>
    const nodes = kind === 'opening' ? tunedOpeningGlassNodes(this) : tunedInteriorGlassNodes(this)
    const saved = Object.fromEntries(Object.keys(nodes).map((key) => [key, own[key]]))
    Object.assign(own, nodes)
    try {
      return setup.call(this, builder)
    } finally {
      Object.assign(own, saved)
    }
  }

  const setupEnvironment = proto.setupEnvironment
  proto.setupEnvironment = function (builder) {
    if (!isDaylightRenderer(builder.renderer)) return setupEnvironment.call(this, builder)
    const ctx = builder.context as any
    const skyEnclosure = ctx.getSkyEnclosure?.(builder) ?? null
    const localSpecular = ctx.getRoomSpecular?.(builder) ?? null
    const isReflectiveOpening =
      classifyDaylightGlass(this, (builder as any).object) === 'opening' &&
      (this.roughness ?? 0.1) <= 0.25
    const specularBoost = isReflectiveOpening ? 1.55 : 1
    if (!skyEnclosure && !localSpecular && specularBoost === 1) {
      return setupEnvironment.call(this, builder)
    }
    const baseEnv = setupEnvironment.call(this, builder) as EnvironmentNode | null
    const rawEnvNode = baseEnv
      ? (baseEnv as any).envNode
      : ((builder as any).environmentNode ?? null)
    if (!rawEnvNode && !localSpecular) return baseEnv
    if (!localSpecular)
      return new DaylightRoomEnvironmentNode(rawEnvNode, skyEnclosure, null, specularBoost)
    if (ctx.roomProbesEnabled === false)
      return new DaylightRoomEnvironmentNode(rawEnvNode, skyEnclosure, localSpecular, specularBoost)
    const probes = roomProbeBindings(builder.renderer)
    const room = ctx.getProbeRoom?.(builder) ?? daylightRooms.probeRoomNode()
    const outsideMask = ctx.getOutsideMask?.(builder) ?? daylightRooms.exteriorMaskNode(room)
    const indoor = outsideMask.equal(0)
    return new DaylightRoomEnvironmentNode(
      rawEnvNode,
      skyEnclosure,
      null,
      specularBoost,
      null,
      (rad, clearcoat) => {
        probes.addRadiance(
          room,
          indoor,
          localSpecular,
          rad,
          this.isMeshPhysicalNodeMaterial ? clearcoat : null,
          normalView,
          roughness,
          clearcoatNormalView,
          clearcoatRoughness,
        )
      },
    )
  }

  const setupDiffuseColor = proto.setupDiffuseColor
  proto.setupDiffuseColor = function (builder) {
    setupDiffuseColor.call(this, builder)
    if (!hooked(this, builder)) return
    const rgb = diffuseColor.rgb
    const clamped = rgb.mul(ALBEDO_HI - ALBEDO_LO).add(ALBEDO_LO)
    diffuseColor.assign(vec4(mix(rgb, clamped, daylightUniforms.albedoClamp), diffuseColor.a))
  }

  const setupVariants = proto.setupVariants
  proto.setupVariants = function (builder) {
    setupVariants.call(this, builder)
    if (!isDaylightRenderer(builder.renderer)) return
    if (hooked(this, builder) && matte(this)) diffuseRoughness.assign(daylightUniforms.eon)
    // Exterior architectural panes get a neutral low-E reflection coat without dulling interiors.
    if (
      classifyDaylightGlass(this, (builder as any).object) === 'opening' &&
      (this.roughness ?? 0.1) <= 0.25
    ) {
      specularColor.assign(vec3(0.1))
      specularColorBlended.assign(vec3(0.1))
    }
  }

  const physical = MeshPhysicalNodeMaterial.prototype
  const setupPhysicalVariants = physical.setupVariants
  physical.setupVariants = function (builder) {
    setupPhysicalVariants.call(this, builder)
    if (!this.useAnisotropy || !isDaylightRenderer(builder.renderer)) return

    // The r187 derivative frame can collapse on missing/degenerate UVs. Anisotropic GGX
    // needs an orthonormal frame even when its two roughnesses are equal.
    const n = normalView
    const t = anisotropyT.sub(n.mul(dot(n, anisotropyT))).toVar()
    const b = n.cross(t).toVar()
    const handedness = dot(b, anisotropyB).toVar()
    If(abs(handedness).greaterThan(1e-6), () => {
      anisotropyT.assign(normalize(t))
      anisotropyB.assign(normalize(b).mul(handedness.sign()))
    }).Else(() => {
      // No surface direction is defined. Use the isotropic lobe in a regular basis.
      anisotropy.assign(0)
      alphaT.assign(roughness.pow2())
      const axis = select(abs(n.z).lessThan(0.9), vec3(0, 0, 1), vec3(0, 1, 0))
      anisotropyT.assign(normalize(axis.cross(n)))
      anisotropyB.assign(n.cross(anisotropyT))
    })
  }

  const setupLightingModel = proto.setupLightingModel
  proto.setupLightingModel = function (builder) {
    if (!hooked(this, builder) || !matte(this)) return setupLightingModel.call(this, builder)
    // The eighth flag enables EON rough diffuse (fed by `diffuseRoughness` above).
    return new PhysicalLightingModel(false, false, false, false, false, false, false, true)
  }

  const setupLighting = proto.setupLighting
  proto.setupLighting = function (builder) {
    if (hooked(this, builder) && !this.emissiveNode && isHighlight(this)) {
      // Editor highlights: the tint keeps its on-screen strength whatever the exposure.
      this.emissiveNode = materialEmissive.mul(daylightUniforms.emitterExpInv)
      try {
        return setupLighting.call(this, builder)
      } finally {
        this.emissiveNode = null
      }
    }
    if (!hooked(this, builder) || !emitter(this)) return setupLighting.call(this, builder)
    // Build-time only: the emission joins this compile without touching the material.
    // Glowing surfaces (screens, signs; lamps get their own materials): brighter at night, kept
    // out of the night exposure lift.
    const u = daylightUniforms
    this.emissiveNode = materialEmissive.mul(
      float(1).add(u.lampLevel.mul(u.emissiveBoost).mul(u.glowComp)),
    )
    try {
      return setupLighting.call(this, builder)
    } finally {
      this.emissiveNode = null
    }
  }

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
}
