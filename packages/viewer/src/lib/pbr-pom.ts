import {
  Color,
  DataTexture,
  LinearFilter,
  LinearMipmapLinearFilter,
  Matrix3,
  NoColorSpace,
  RGBAFormat,
  SRGBColorSpace,
  type Texture,
  Vector2,
} from 'three'
import {
  Break,
  cameraPosition,
  Fn,
  float,
  If,
  Loop,
  materialAnisotropyVector,
  materialClearcoatRoughness,
  materialReference,
  materialRoughness,
  mix,
  nodeObject,
  normalMap,
  normalView,
  normalViewGeometry,
  positionView,
  positionViewDirection,
  positionWorld,
  select,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
} from 'three/tsl'
import {
  MeshPhysicalNodeMaterial,
  type MeshStandardNodeMaterial,
  Node,
  type NodeBuilder,
} from 'three/webgpu'
import { packedTexture, sharesPomUvs } from './material-sampler-pack'
import { disableTextureMatrix } from './three-internals'

/** Tracks node-graph bindings created by POM so clearing never disturbs unrelated custom shaders. */
const pomOwnedNodes = new WeakSet<object>()

export function isPomNode(node: object | null | undefined) {
  return !!node && pomOwnedNodes.has(node)
}

const POM_SLOTS = ['colorNode', 'normalNode', 'roughnessNode', 'metalnessNode', 'aoNode'] as const

const POM_MIN_VIEW_Z = 0.18
const POM_MAX_LAYERS = 16
const POM_MIN_LAYERS = 6
const POM_FADE_START_M = 10
export const POM_FADE_END_M = 15
const distanceToCamera = cameraPosition.sub(positionWorld).length().toVar()
const farWeight = smoothstep(POM_FADE_START_M, POM_FADE_END_M, distanceToCamera).toVar()

// Keep authored gloss up close. At distance limit unresolved highlights without
// reducing existing normal-variance filtering or broadening already rough surfaces.
export function farRoughness(base: Node<'float'>) {
  return mix(base, base.max(0.18), farWeight)
}

const physicalRoughness = farRoughness(materialRoughness)
const coatRoughness = farRoughness(materialClearcoatRoughness)

// Non-null fallbacks prevent crashes during override passes (e.g. shadow depth passes whose MeshDepthNodeMaterial lacks `.color`).
const FALLBACK_COLOR = new Color(0xffffff)
const FALLBACK_NORMAL_SCALE = new Vector2(1, 1)
const IDENTITY_MATRIX = new Matrix3()

/** Creates an isolated 1x1 fallback DataTexture with mipmap filter params matching loaded PBR maps. */
function makeFallbackTexture(colorSpace: typeof SRGBColorSpace | typeof NoColorSpace): DataTexture {
  const tex = new DataTexture(new Uint8Array([255, 255, 255, 255]), 1, 1, RGBAFormat)
  tex.colorSpace = colorSpace
  tex.minFilter = LinearMipmapLinearFilter
  tex.magFilter = LinearFilter
  tex.generateMipmaps = true
  tex.needsUpdate = true
  return tex
}

/**
 * Wraps an opaque POM `colorNode` so shadow passes (`isShadowPassMaterial`) short-circuit to
 * constant alpha without pulling the 16-step raymarch and color texture into shadow shaders.
 */
class ShadowOpaqueColorNode extends (Node as unknown as {
  new (nodeType?: string | null): Node<'vec4'>
}) {
  readonly isShadowOpaqueColorNode = true
  colorNode: Node<'vec4'>

  constructor(colorNode: Node<'vec4'>) {
    super('vec4')
    this.colorNode = colorNode
  }

  override setup(builder: NodeBuilder) {
    const mat = (builder as { material?: { isShadowPassMaterial?: boolean } } | undefined)?.material
    if (mat?.isShadowPassMaterial) {
      return vec4(0, 0, 0, 1) as unknown as Node
    }
    return this.colorNode as unknown as Node
  }
}

type PomStage = {
  marchedUv: Node<'vec2'>
  hitHeight: Node<'float'>
  orm?: Node<'vec4'>
  gradX: Node<'vec2'>
  gradY: Node<'vec2'>
}

export const PHYSICAL_MAP_SLOTS = [
  'clearcoatMap',
  'clearcoatRoughnessMap',
  'iridescenceMap',
  'iridescenceThicknessMap',
  'anisotropyMap',
  'sheenColorMap',
  'sheenRoughnessMap',
  'thicknessMap',
] as const
type PhysicalMapSlot = (typeof PHYSICAL_MAP_SLOTS)[number]
const physicalNodeSlots = [
  'clearcoatNode',
  'clearcoatRoughnessNode',
  'iridescenceNode',
  'iridescenceThicknessNode',
  'anisotropyNode',
  'sheenNode',
  'sheenRoughnessNode',
  'thicknessNode',
] as const
type PhysicalSlot = (typeof physicalNodeSlots)[number]
type PhysicalGraph = Partial<Record<PhysicalSlot, Node>>

const scalar = (property: string) =>
  materialReference(property, 'float') as unknown as Node<'float'>
const rgbMap = (slot: PhysicalMapSlot) =>
  materialReference(slot, 'texture') as unknown as Node<'vec4'>

// r187 MaterialNode has no iridescence mask branch, and reads sheen roughness
// from alpha. Pascal's linear masks are RGB, including the PNG originals.
const filmMask = scalar('iridescence').mul(rgbMap('iridescenceMap').r)
const sheenMask = scalar('sheenRoughness').mul(rgbMap('sheenRoughnessMap').r).clamp(0.0001, 1)
export function applyPhysicalMasks(material: MeshPhysicalNodeMaterial, packed?: Node<'vec4'>) {
  if (packed) {
    if (material.clearcoat > 0) {
      material.clearcoatNode = scalar('clearcoat').mul(packed.r)
      material.clearcoatRoughnessNode = farRoughness(scalar('clearcoatRoughness').mul(packed.g))
    }
    if (material.iridescence > 0) {
      material.iridescenceNode = scalar('iridescence').mul(packed.b)
      material.iridescenceThicknessNode = mix(
        scalar('iridescenceThicknessMinimum'),
        scalar('iridescenceThicknessMaximum'),
        packed.a,
      )
    }
  } else if (!material.iridescenceNode || material.iridescenceNode === filmMask) {
    material.iridescenceNode = material.iridescenceMap && material.iridescence > 0 ? filmMask : null
  }
  if (!material.clearcoatRoughnessNode || material.clearcoatRoughnessNode === coatRoughness) {
    material.clearcoatRoughnessNode =
      material.clearcoat > 0 && !material.transparent ? coatRoughness : null
  }
  if (!material.sheenRoughnessNode || material.sheenRoughnessNode === sheenMask) {
    material.sheenRoughnessNode = material.sheenRoughnessMap ? sheenMask : null
  }
}

export function applyPackedPhysicalMasks(material: MeshPhysicalNodeMaterial) {
  const fallback = makeFallbackTexture(NoColorSpace)
  fallback.channel = material.clearcoatMap!.channel
  const packed = texture(fallback)
  packed.mergeable = false
  packed.onObjectUpdate(({ material: active }) => packedTexture(active, 'tier4') ?? fallback)
  applyPhysicalMasks(material, packed)
}

function physicalPomGraph(
  stage: PomStage,
  slots: readonly PhysicalMapSlot[],
  tier4: boolean,
): PhysicalGraph {
  const packed = tier4
    ? sampleSharedGradTexture(NoColorSpace, stage, (material) => packedTexture(material, 'tier4'))
    : undefined
  const sample = (slot: PhysicalMapSlot) =>
    sampleSharedGradTexture(
      slot === 'sheenColorMap' ? SRGBColorSpace : NoColorSpace,
      stage,
      (material) => (material as MeshPhysicalNodeMaterial | undefined)?.[slot],
    ) as unknown as Node<'vec4'>
  const graph: PhysicalGraph = {}
  if (slots.includes('clearcoatMap'))
    graph.clearcoatNode = scalar('clearcoat').mul(packed?.r ?? sample('clearcoatMap').r)
  if (slots.includes('clearcoatRoughnessMap'))
    graph.clearcoatRoughnessNode = farRoughness(
      scalar('clearcoatRoughness').mul(packed?.g ?? sample('clearcoatRoughnessMap').g),
    )
  if (slots.includes('iridescenceMap'))
    graph.iridescenceNode = scalar('iridescence').mul(packed?.b ?? sample('iridescenceMap').r)
  if (slots.includes('iridescenceThicknessMap')) {
    graph.iridescenceThicknessNode = mix(
      scalar('iridescenceThicknessMinimum'),
      scalar('iridescenceThicknessMaximum'),
      packed?.a ?? sample('iridescenceThicknessMap').g,
    )
  }
  if (slots.includes('anisotropyMap')) {
    const brush = sample('anisotropyMap')
    const direction = brush.rg.mul(2).sub(1)
    // An interpolated pair of opposing directions may have zero length.
    const unit = direction.div(direction.length().max(1e-5))
    const { x, y } = materialAnisotropyVector
    graph.anisotropyNode = vec2(
      x.mul(unit.x).sub(y.mul(unit.y)),
      y.mul(unit.x).add(x.mul(unit.y)),
    ).mul(brush.b)
  }
  if (slots.includes('sheenColorMap')) {
    const tint = materialReference('sheenColor', 'color') as unknown as Node<'vec3'>
    graph.sheenNode = tint.mul(scalar('sheen')).mul(sample('sheenColorMap').rgb)
  }
  if (slots.includes('sheenRoughnessMap'))
    graph.sheenRoughnessNode = scalar('sheenRoughness')
      .mul(sample('sheenRoughnessMap').r)
      .clamp(0.0001, 1)
  if (slots.includes('thicknessMap'))
    graph.thicknessNode = scalar('thickness').mul(sample('thicknessMap').g)
  return graph
}

type SharedPomGraph = {
  physical?: PhysicalGraph
  colorNode: Node<'vec4'> | null
  normalNode: Node<'vec3'> | null
  roughnessNode: Node<'float'> | null
  metalnessNode: Node<'float'> | null
  aoNode: Node<'float'> | null
}

const sharedPomCache = new Map<string, SharedPomGraph>()

const pomHeightByMaterial = new WeakMap<object, Texture>()
const pomHeightById = new Map<number, WeakRef<Texture>>()
const trackedPomHeightDisposes = new WeakSet<Texture>()

function registerPomHeight(material: MeshStandardNodeMaterial, pomHeightMap: Texture): void {
  pomHeightByMaterial.set(material, pomHeightMap)
  pomHeightById.set(pomHeightMap.id, new WeakRef(pomHeightMap))
  if (!trackedPomHeightDisposes.has(pomHeightMap)) {
    trackedPomHeightDisposes.add(pomHeightMap)
    pomHeightMap.addEventListener('dispose', () => {
      const current = pomHeightById.get(pomHeightMap.id)?.deref()
      if (!current || current === pomHeightMap) {
        pomHeightById.delete(pomHeightMap.id)
      }
    })
  }
}

export function resolvePomHeight(material: unknown): Texture | undefined {
  if (!material || typeof material !== 'object') return undefined
  const direct = pomHeightByMaterial.get(material)
  if (direct?.isTexture === true) return direct
  const id = (material as MaterialPartial)?.userData?.__pomHeightId
  if (typeof id === 'number') {
    const live = pomHeightById.get(id)?.deref()
    if (live?.isTexture === true) return live
  }
  return undefined
}

type MaterialPartial = Partial<MeshStandardNodeMaterial> | undefined

// A Metal adapter can offer 32 sampled textures but only 16 samplers. r187 allocates
// one sampler per filtered texture, even when WebGPUTextureUtils uses the same sampler
// descriptor. Keep independent texture bindings, UVs and gradients. Only share the
// sampler for matching material inputs if the generated fragment would exceed the device.
type SamplerBinding = {
  isSampler?: boolean
  isSampledTexture?: boolean
  name: string
  textureNode: {
    value: Texture
    getBase?(): object
    gatherNode?: unknown
    isStorageTextureNode?: boolean
    isSampleCompare?(): boolean
  }
}
type TextureReference = { isMaterialReferenceNode?: boolean; property: string; node: object | null }
type MaterialBuilder = NodeBuilder & {
  shaderStage: string | null
  bindings: { fragment: Record<string, SamplerBinding[]> }
  nodes: Set<unknown>
  buildCode(): void
  isUnfilterable(texture: Texture): boolean
  fragmentShader: string
}
const pomSources = new WeakMap<object, (material: MaterialPartial) => Texture | null | undefined>()

export function shareMaterialSamplers(builder: NodeBuilder) {
  const limits = (
    builder.renderer.backend as { device?: { limits?: { maxSamplersPerShaderStage?: number } } }
  ).device?.limits
  const limit = limits?.maxSamplersPerShaderStage
  if (!limit || !builder.material) return
  const material = builder.material as MeshPhysicalNodeMaterial
  const wgsl = builder as MaterialBuilder
  const buildCode = wgsl.buildCode
  wgsl.buildCode = function () {
    this.buildCode = buildCode
    const groups = this.bindings.fragment
    const samplers = Object.values(groups)
      .flat()
      .filter((b) => b.isSampler && !b.isSampledTexture)
    if (samplers.length <= limit || !groups.object) return buildCode.call(this)
    const aliases = new Map<string, string>()
    const canonical = new Map<string, string>()
    const omitted = new Set<Texture>()
    // Non-POM MaterialReferences already expose the current source, while shared
    // POM texture nodes initially carry an independent fallback for each slot.
    const sources = new Set([
      material.map,
      material.normalMap,
      material.roughnessMap,
      material.metalnessMap,
      material.aoMap,
      ...PHYSICAL_MAP_SLOTS.map((slot) => material[slot]),
    ])
    // Every material shares Three's reference nodes. A staged build (`buildInStages`) lets frames
    // draw before this point, which leaves the textures of the last draw in them.
    const slots = new Map<object, Texture | null>()
    for (const node of this.nodes) {
      const { isMaterialReferenceNode, property, node: slot } = node as TextureReference
      if (isMaterialReferenceNode && slot && 'isTextureNode' in slot)
        slots.set(slot, material[property as 'map'])
    }
    const shareable2d = (
      binding: SamplerBinding,
      map: Texture | null | undefined,
    ): map is Texture =>
      Boolean(
        map?.isTexture &&
          !('isDepthTexture' in map) &&
          !('isCubeTexture' in map) &&
          !('isVideoTexture' in map) &&
          !('isExternalTexture' in map) &&
          !('wrapR' in map) &&
          !('compareFunction' in map && map.compareFunction != null) &&
          binding.textureNode.gatherNode == null &&
          binding.textureNode.isStorageTextureNode !== true &&
          binding.textureNode.isSampleCompare?.() !== true,
      )
    const share = (binding: SamplerBinding, map: Texture) => {
      const { value } = binding.textureNode
      const key = [map.minFilter, map.magFilter, map.wrapS, map.wrapT, map.anisotropy].join('/')
      const first = canonical.get(key)
      if (!first) {
        canonical.set(key, binding.name)
        return
      }
      if (samplers.some((b) => b !== binding && b.textureNode.value === value)) return
      aliases.set(binding.name, first)
      omitted.add(value)
    }
    const customCandidates: Array<{ binding: SamplerBinding; map: Texture }> = []
    for (const binding of groups.object) {
      if (!binding.isSampler || binding.isSampledTexture) continue
      const { textureNode } = binding
      const { value } = textureNode
      const base = textureNode.getBase?.() ?? textureNode
      const fromSlot = slots.has(base)
      const current = (fromSlot ? slots.get(base) : value) ?? null
      const pom = pomSources.get(binding.textureNode)?.(material)
      const map = pom ?? (sources.has(current) ? current : null)
      if (map) {
        if (shareable2d(binding, map)) share(binding, map)
      } else if (!fromSlot && shareable2d(binding, current)) {
        customCandidates.push({ binding, map: current })
      }
    }
    // Custom TSL materials (e.g. multi-layer terrain/surface plugins) bind their own 2D textures
    // outside standard material slots. Only share their matching samplers when standard-slot
    // sharing alone still exceeds the device's per-stage sampler cap.
    if (samplers.length - aliases.size > limit && customCandidates.length) {
      const customCanonical = new Map<string, string>()
      for (const { binding, map } of customCandidates) {
        const { value } = binding.textureNode
        const key = [map.minFilter, map.magFilter, map.wrapS, map.wrapT, map.anisotropy].join('/')
        const first = customCanonical.get(key)
        if (!first) {
          customCanonical.set(key, binding.name)
          continue
        }
        if (samplers.some((b) => b !== binding && b.textureNode.value === value)) continue
        aliases.set(binding.name, first)
        omitted.add(value)
      }
    }
    if (!aliases.size) return buildCode.call(this)
    // At buildCode all sampling instructions already exist. Let Three number both
    // stages' bindings, suppressing just the redundant sampler declarations.
    groups.object = groups.object.filter((b) => !aliases.has(b.name))
    const unfilterable = this.isUnfilterable
    this.isUnfilterable = (map) =>
      (this.shaderStage === 'fragment' && omitted.has(map)) || unfilterable.call(this, map)
    try {
      buildCode.call(this)
      this.fragmentShader = this.fragmentShader.replace(
        /\b\w+_sampler\b/g,
        (name) => aliases.get(name) ?? name,
      )
    } finally {
      this.isUnfilterable = unfilterable
    }
  }
}

function createSharedPomStage(channel: number, heightChannel: 'r' | 'a'): PomStage {
  const heightFallback = makeFallbackTexture(NoColorSpace)
  const heightBase = texture(heightFallback, vec2())
  disableTextureMatrix(heightBase)
  ;(heightBase as unknown as { mergeable: boolean }).mergeable = false

  const readPomHeight = ({ material }: { material?: object | null }) =>
    (heightChannel === 'a' ? packedTexture(material, 'ormh') : undefined) ??
    resolvePomHeight(material) ??
    heightFallback

  const matrix = uniform(IDENTITY_MATRIX.clone()).onObjectUpdate(({ material }) => {
    const std = material as MaterialPartial
    const map = std?.map?.isTexture === true ? std.map : undefined
    const nrm = std?.normalMap?.isTexture === true ? std.normalMap : undefined
    const current = map ?? nrm ?? resolvePomHeight(material)
    if (current) {
      if (current.matrixAutoUpdate) current.updateMatrix()
      return current.matrix
    }
    return IDENTITY_MATRIX
  })

  const pomScaleRef = uniform(0).onObjectUpdate(({ material }) => {
    const s = (material as MaterialPartial)?.userData?.__pomScale
    return typeof s === 'number' ? s : 0
  })

  const baseUv = (matrix.mul(vec3(uv(channel), 1)) as unknown as Node<'vec3'>).xy
  const baseDuDx = baseUv.dFdx()
  const baseDuDy = baseUv.dFdy()
  const gradX = baseDuDx.clamp(-0.1, 0.1) as unknown as Node<'vec2'>
  const gradY = baseDuDy.clamp(-0.1, 0.1) as unknown as Node<'vec2'>

  const sampleHeight = (coord: Node<'vec2'>) => {
    // Each cloned TextureNode must own its update hook & matrix flag so all 4 samples merge cleanly into 1 WGSL binding.
    const node = heightBase.sample(coord).level(float(0))
    disableTextureMatrix(node)
    node.onObjectUpdate(readPomHeight)
    return node[heightChannel]
  }

  const hit = Fn(() => {
    // Declare derivative locals in guaranteed uniform control flow before entering `If(...)` (WGSL rule).
    const uvVar = vec2(baseUv).toVar()
    const dUvDx = baseDuDx.toVar()
    const dUvDy = baseDuDy.toVar()
    const dpDx = positionView.dFdx().toVar()
    const dpDy = positionView.dFdy().toVar()

    // With flat shading r187 derives this normal from screen-space derivatives too.
    const geomN = normalViewGeometry
    const ndotv = positionViewDirection.dot(geomN).abs().toVar()
    const relief = farWeight.oneMinus().toVar()
    const outUv = vec2(uvVar).toVar()
    // Height one is neutral for the fallback cavity term when the march is disabled.
    const outHit = float(1).toVar()

    If(distanceToCamera.lessThan(float(POM_FADE_END_M)), () => {
      const grazing = smoothstep(float(0.08), float(0.32), ndotv)
      // Gate the original scale so even shallow relief fades continuously to zero.
      const scale = pomScaleRef.mul(grazing).toVar()
      If(scale.greaterThan(0.0005), () => {
        const effScale = scale.mul(relief)
        outHit.assign(sampleHeight(uvVar as unknown as Node<'vec2'>))
        // Derive view-space cotangent frame directly from baseUv (works without mesh tangents).
        const q1perp = dpDy.cross(geomN)
        const q0perp = geomN.cross(dpDx)
        const tRaw = q1perp.mul(dUvDx.x).add(q0perp.mul(dUvDy.x))
        const bRaw = q1perp.mul(dUvDx.y).add(q0perp.mul(dUvDy.y))
        const det = tRaw.dot(tRaw).max(bRaw.dot(bRaw))
        const invLen = select(det.greaterThan(1e-12), det.inverseSqrt(), float(0))
        const tVec = tRaw.mul(invLen)
        const bVec = bRaw.mul(invLen)

        const viewTanX = positionViewDirection.dot(tVec)
        const viewTanY = positionViewDirection.dot(bVec)
        const viewTanZ = ndotv.max(float(POM_MIN_VIEW_Z))

        const layers = mix(
          float(POM_MAX_LAYERS),
          float(POM_MIN_LAYERS),
          viewTanZ.clamp(0, 1),
        ).toVar()
        const layerDepth = float(1).div(layers).toVar()
        const deltaUv = vec2(viewTanX, viewTanY).div(viewTanZ).mul(effScale).div(layers).toVar()

        const curUv = vec2(uvVar).toVar()
        const curLayerDepth = float(0).toVar()
        const curDepth = float(1).sub(outHit).toVar()

        Loop(POM_MAX_LAYERS, () => {
          If(curLayerDepth.greaterThanEqual(curDepth), () => {
            Break()
          })
          curUv.subAssign(deltaUv)
          curLayerDepth.addAssign(layerDepth)
          curDepth.assign(float(1).sub(sampleHeight(curUv as unknown as Node<'vec2'>)))
        })

        // Linear hit refinement between straddling height-field layers (skip on zero-step top hits).
        If(curLayerDepth.greaterThan(0), () => {
          const prevUv = curUv.add(deltaUv)
          const after = curLayerDepth.sub(curDepth)
          const prevDepth = float(1).sub(sampleHeight(prevUv as unknown as Node<'vec2'>))
          const before = prevDepth.sub(curLayerDepth.sub(layerDepth))
          const weight = after.div(after.add(before).max(1e-4)).clamp(0, 1)
          outUv.assign(mix(curUv, prevUv, weight))
          outHit.assign(sampleHeight(outUv as unknown as Node<'vec2'>))
        })
      })
    })

    return vec3(outUv.x, outUv.y, outHit)
  })
    .once()()
    .toVar() as unknown as Node<'vec3'>

  // All taps and the final filtered ORM sample must share this exact TextureNode base.
  // Three assigns a separate binding to each non-mergeable base, even for the same texture.
  const marchedUv = hit.xy
  const orm = heightChannel === 'a' ? heightBase.sample(marchedUv).grad(gradX, gradY) : undefined
  if (orm) {
    disableTextureMatrix(orm)
    orm.onObjectUpdate(readPomHeight)
  }
  return {
    orm,
    marchedUv,
    hitHeight: (hit as unknown as { z: Node<'float'> }).z,
    gradX,
    gradY,
  }
}

function sampleSharedGradTexture(
  colorSpace: typeof SRGBColorSpace | typeof NoColorSpace,
  stage: PomStage,
  readTexture: (mat: MaterialPartial) => Texture | null | undefined,
) {
  const fallback = makeFallbackTexture(colorSpace)
  const base = texture(fallback, vec2())
  disableTextureMatrix(base)
  ;(base as unknown as { mergeable: boolean }).mergeable = false
  const node = base.sample(stage.marchedUv).grad(stage.gradX, stage.gradY)
  disableTextureMatrix(node)
  pomSources.set(base, readTexture)
  node.onObjectUpdate(({ material }: { material?: unknown }) => {
    const tex = readTexture(material as MaterialPartial)
    return tex?.isTexture === true ? tex : fallback
  })
  return node
}

function getSharedPomGraph(
  channel: number,
  hasMap: boolean,
  hasAlphaTest: boolean,
  hasNormal: boolean,
  hasRoughness: boolean,
  hasMetalness: boolean,
  hasAo: boolean,
  offsetAo: boolean,
  heightChannel: 'r' | 'a',
  tier4: boolean,
  physicalSlots?: PhysicalMapSlot[],
): SharedPomGraph {
  const key = `${heightChannel}:${tier4}:${channel}:${hasMap ? 1 : 0}:${hasAlphaTest ? 1 : 0}:${hasNormal ? 1 : 0}:${hasRoughness ? 1 : 0}:${hasMetalness ? 1 : 0}:${hasAo ? 1 : 0}:${offsetAo ? 1 : 0}${physicalSlots?.join(',') ?? ''}`
  const existing = sharedPomCache.get(key)
  if (existing) return existing

  const main =
    hasMap || hasRoughness || hasMetalness || hasAo || hasNormal || physicalSlots?.length
      ? createSharedPomStage(channel, heightChannel)
      : null

  let colorNode: Node<'vec4'> | null = null
  if (hasMap && main) {
    const colorScalar = uniform(FALLBACK_COLOR.clone()).onObjectUpdate(({ material: active }) => {
      const c = (active as MaterialPartial)?.color
      return c && typeof c.r === 'number' ? c : FALLBACK_COLOR
    }) as unknown as Node<'vec3'>
    const texSample = sampleSharedGradTexture(SRGBColorSpace, main, (mat) => mat?.map)
    // Add gentle height-cavity darkening only when no explicit AO map supplies crevasse occlusion.
    const cavity = hasAo
      ? float(1)
      : mix(mix(float(0.86), float(1), main.hitHeight), float(1), farWeight)
    const rgb = (texSample as unknown as { rgb: Node<'vec3'> }).rgb.mul(colorScalar).mul(cavity)
    if (hasAlphaTest) {
      const alpha = (texSample as unknown as { a: Node<'float'> }).a
      colorNode = vec4(rgb, alpha) as unknown as Node<'vec4'>
    } else {
      colorNode = nodeObject(
        new ShadowOpaqueColorNode(vec4(rgb, float(1)) as unknown as Node<'vec4'>),
      ) as unknown as Node<'vec4'>
    }
  }

  let normalNode: Node<'vec3'> | null = null
  if (hasNormal && main) {
    // ONE march per fragment: the stage is a `.once()` Fn without sub-build keys, so the NORMAL
    // sub-build (three r187 `ShaderCallNodeInternal.call`: `properties['default']`) reuses the
    // `vec3(uv, height)` var the color/roughness slots already declared at main() top level
    // instead of re-running the 16-layer loop + binding the height map twice.
    const sampledNormal = (
      sampleSharedGradTexture(NoColorSpace, main, (mat) => mat?.normalMap) as unknown as {
        xyz: Node<'vec3'>
      }
    ).xyz
    const normalScaleRef = uniform(FALLBACK_NORMAL_SCALE.clone()).onObjectUpdate(
      ({ material: active }) => {
        const s = (active as MaterialPartial)?.normalScale
        return s && typeof s.x === 'number' ? s : FALLBACK_NORMAL_SCALE
      },
    ) as unknown as Node<'vec2'>
    normalNode = normalMap(sampledNormal, normalScaleRef) as unknown as Node<'vec3'>
  }

  let roughnessNode: Node<'float'> | null = null
  if (hasRoughness && main) {
    const roughScalar = uniform(1).onObjectUpdate(({ material: active }) => {
      const r = (active as MaterialPartial)?.roughness
      return typeof r === 'number' ? r : 1
    }) as unknown as Node<'float'>
    const roughSample =
      main.orm?.g ??
      (
        sampleSharedGradTexture(NoColorSpace, main, (mat) => mat?.roughnessMap) as unknown as {
          g: Node<'float'>
        }
      ).g
    let rough = roughScalar.mul(roughSample).clamp(0, 1)
    if (hasNormal) {
      // Kaplanyan/Toksvig Specular AA matching pbr-micro-detail.ts.
      const dx = normalView.dFdx()
      const dy = normalView.dFdy()
      const variance = dx.dot(dx).add(dy.dot(dy)).mul(0.25).min(0.18)
      rough = rough.pow(4).add(variance).min(1).sqrt().sqrt()
    }
    roughnessNode = farRoughness(rough)
  }

  let metalnessNode: Node<'float'> | null = null
  if (hasMetalness && main) {
    const metalScalar = uniform(0).onObjectUpdate(({ material: active }) => {
      const v = (active as MaterialPartial)?.metalness
      return typeof v === 'number' ? v : 0
    }) as unknown as Node<'float'>
    const metalSample =
      main.orm?.b ??
      (
        sampleSharedGradTexture(NoColorSpace, main, (mat) => mat?.metalnessMap) as unknown as {
          b: Node<'float'>
        }
      ).b
    metalnessNode = metalScalar.mul(metalSample) as unknown as Node<'float'>
  }

  let aoNode: Node<'float'> | null = null
  // Baked AO has its own unwrap. Leave it to Three's materialAO rather than displacing it.
  if (offsetAo && main) {
    const aoIntensity = uniform(1).onObjectUpdate(({ material: active }) => {
      const v = (active as MaterialPartial)?.aoMapIntensity
      return typeof v === 'number' ? v : 1
    }) as unknown as Node<'float'>
    const aoSample =
      main.orm?.r ??
      (
        sampleSharedGradTexture(NoColorSpace, main, (mat) => mat?.aoMap) as unknown as {
          r: Node<'float'>
        }
      ).r
    aoNode = mix(float(1), aoSample, aoIntensity) as unknown as Node<'float'>
  }

  const graph: SharedPomGraph = {
    colorNode,
    normalNode,
    roughnessNode,
    metalnessNode,
    aoNode,
    physical:
      main && physicalSlots?.length ? physicalPomGraph(main, physicalSlots, tier4) : undefined,
  }
  sharedPomCache.set(key, graph)
  return graph
}

function assignOwnedSlot(
  material: MeshStandardNodeMaterial,
  slot: (typeof POM_SLOTS)[number] | PhysicalSlot,
  next: unknown,
): void {
  const mat = material as unknown as Record<string, unknown>
  if (next) {
    pomOwnedNodes.add(next)
    mat[slot] = next
  } else if (mat[slot] && pomOwnedNodes.has(mat[slot] as object)) {
    mat[slot] = null
  }
}

/** Clears only node-graph hooks previously installed by POM. */
export function clearPomFinish(material: MeshStandardNodeMaterial): void {
  const mat = material as unknown as Record<string, unknown>
  for (const slot of POM_SLOTS) {
    if (mat[slot] && pomOwnedNodes.has(mat[slot] as object)) {
      mat[slot] = null
    }
  }
  if (material instanceof MeshPhysicalNodeMaterial) {
    for (const slot of physicalNodeSlots) assignOwnedSlot(material, slot, null)
    applyPhysicalMasks(material)
  }
  pomHeightByMaterial.delete(material)
  if (material.userData) {
    delete material.userData.__pomHeightChannel
    delete material.userData.__pomHeightId
    delete material.userData.__pomScale
  }
}

export type ApplyPomFinishOptions = {
  /**
   * Keep the shared POM graph wired at `pomScale === 0`. The march sits behind the
   * `scale > 0.0005` branch, so a zero scale skips every height tap at run time
   * while the material keeps its final shader shape (no recompile when the scale or the
   * height map arrives later).
   */
  keepGraphAtZero?: boolean
  packedTier4?: boolean
}

/**
 * Wires distance-guarded TSL Parallax Occlusion Mapping across loaded PBR maps using shared
 * structural graphs keyed by variant, so POM materials reuse the same WebGPU pipelines.
 * Returns whether the POM graph is wired on `material`.
 */
export function applyPomFinish(
  material: MeshStandardNodeMaterial,
  pomHeightMap: Texture | null | undefined,
  pomScale: number,
  options?: ApplyPomFinishOptions,
): boolean {
  const scaleWired = pomScale > 0 || (options?.keepGraphAtZero === true && pomScale >= 0)
  if (!pomHeightMap || !scaleWired || material.transparent) {
    clearPomFinish(material)
    return false
  }

  registerPomHeight(material, pomHeightMap)
  // Keep userData strictly JSON-serializable so Material.clone() never turns textures into plain objects.
  material.userData ??= {}
  material.userData.__pomHeightId = pomHeightMap.id
  material.userData.__pomScale = pomScale

  const uvSourceMap = material.map ?? material.normalMap ?? pomHeightMap
  const graph = getSharedPomGraph(
    uvSourceMap.channel ?? 0,
    Boolean(material.map),
    material.alphaTest > 0,
    Boolean(material.normalMap),
    Boolean(material.roughnessMap),
    Boolean(material.metalnessMap),
    Boolean(material.aoMap),
    sharesPomUvs(material.aoMap, uvSourceMap),
    material.userData.__pomHeightChannel === 'a' ? 'a' : 'r',
    options?.packedTier4 === true,
    material instanceof MeshPhysicalNodeMaterial
      ? PHYSICAL_MAP_SLOTS.filter((slot) => {
          // A non-null physical node enables its lobe even when the scalar is zero.
          if (
            (slot === 'clearcoatMap' && !material.clearcoat) ||
            (slot === 'anisotropyMap' && !material.anisotropy) ||
            (slot === 'iridescenceMap' && !material.iridescence) ||
            (slot === 'sheenColorMap' && !material.sheen)
          )
            return false
          return sharesPomUvs(material[slot], uvSourceMap)
        })
      : undefined,
  )

  assignOwnedSlot(material, 'colorNode', graph.colorNode)
  assignOwnedSlot(material, 'normalNode', graph.normalNode)
  assignOwnedSlot(material, 'roughnessNode', graph.roughnessNode)
  assignOwnedSlot(material, 'metalnessNode', graph.metalnessNode)
  assignOwnedSlot(material, 'aoNode', graph.aoNode)
  if (material instanceof MeshPhysicalNodeMaterial) {
    if (
      !material.roughnessNode &&
      (material.anisotropy || material.iridescence || material.clearcoat)
    ) {
      assignOwnedSlot(material, 'roughnessNode', physicalRoughness)
    }
    for (const slot of physicalNodeSlots) assignOwnedSlot(material, slot, graph.physical?.[slot])
    applyPhysicalMasks(material)
  }

  return true
}
