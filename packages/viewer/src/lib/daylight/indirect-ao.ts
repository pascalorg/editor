import {
  type Camera,
  LessEqualDepth,
  type Light,
  type Material,
  NormalBlending,
  RGBAFormat,
  type Scene,
  type ToneMapping,
} from 'three'
import { ao as gtao } from 'three/addons/tsl/display/GTAONode.js'
import {
  cameraWorldMatrix,
  context,
  diffuseColor,
  Fn,
  float,
  int,
  mix,
  mrt,
  normalView,
  normalViewGeometry,
  normalWorld,
  property,
  sample,
  screenUV,
  smoothstep,
  texture,
  uniform,
  uv,
  vec3,
  vec4,
} from 'three/tsl'
import {
  type ContextNode,
  Lighting,
  LightsNode,
  type Node,
  type NodeBuilder,
  type NodeFrame,
  NodeMaterial,
  PassNode,
  QuadMesh,
  RedFormat,
  RendererUtils,
  RenderTarget,
  UnsignedByteType,
  Vector2,
  type WebGPURenderer,
} from 'three/webgpu'
import { importedUnlitMaterial } from '../gltf-unlit'
import { createEdgeDepthSampler } from '../ink-edges'
import { packNormalToRGB, unpackRGBToNormal } from '../tsl-compat'
import {
  BentGTAONode,
  createSunContactNode,
  normalizeSafeBentWorld,
  safeNormalizeVec3,
} from './bent-ao'
import { readExpAbFlags } from './exp-ab-flags'
import {
  type BeautyLightingProfile,
  type BeautyLiveRenderState,
  type BeautyScenePass,
  hasVisibleRoomShadowSpots,
} from './room-shadow-lighting'

function transmitsLight(material: NodeBuilder['material']) {
  const glass = material as typeof material & { transmission?: number; transmissionNode?: Node }
  return material.transparent || (glass.transmission ?? 0) > 0 || !!glass.transmissionNode
}

// The imported-unlit marker is per material and is absent from Three's shader cache key.
const receiverWeight = uniform(1).onObjectUpdate(({ material }) =>
  importedUnlitMaterial(material) ? 0 : 1,
)

const indirectDiffuse = property('vec3', 'contactIndirectDiffuse')

/** Single-draw fallback. Carry the lighting model's indirect diffuse term out through
 * the beauty MRT so the contact pass can subtract just the occluded diffuse light. */
class CaptureLights extends LightsNode {
  override setup(builder: NodeBuilder) {
    // LightingContextNode supplies these vec3 nodes. The base NodeBuilder types erase their types.
    const { reflectedLight } = builder.context as {
      reflectedLight?: { indirectDiffuse: Node<'vec3'> }
    }
    const term = reflectedLight?.indirectDiffuse
    const outgoing = super.setup(builder) as Node<'vec3'> | null
    if (!outgoing || !term || transmitsLight(builder.material)) return outgoing
    return Fn(() => {
      const lit = vec3().toVar()
      lit.assign(outgoing)
      indirectDiffuse.assign(term)
      return lit
    })()
  }
}

class CaptureLighting extends Lighting {
  override createNode(lights: Light[] = []) {
    return new CaptureLights().setLights(lights)
  }
}

export function indirectDiffuseAttachment(pass: PassNode) {
  pass.lighting = new CaptureLighting()
  return vec4(indirectDiffuse.mul(receiverWeight), diffuseColor.a)
}

/** Beauty owns the producer sequence so sampling AO never starts a nested scene render
 * inside a material (including reflection and shadow renders). */
export class IndirectAOScenePass extends PassNode implements BeautyScenePass {
  private producers: ReturnType<typeof createAoProducers> | null = null
  private exteriorLighting: Lighting | null = null
  private indoorLighting: Lighting | null = null
  private dualLightingEnabled = false
  private liveFrameRendered = false
  private liveCallDepth = 1
  private liveToneMapping: ToneMapping | null = null
  private liveOutputColorSpace: string | null = null
  private onFirstLiveFrame: (() => void) | null = null
  private disposed = false
  renderAO = true

  isDisposed(): boolean {
    return this.disposed
  }

  /** Retain exterior (0-spot) and indoor (3-spot) Lighting instances on the pass's concrete class. */
  enableRetainedRoomLighting(): void {
    if (this.dualLightingEnabled) return
    const current = this.lighting ?? new Lighting()
    const Ctor = current.constructor as new () => Lighting
    this.exteriorLighting = current
    this.indoorLighting = new Ctor()
    this.lighting = current
    this.dualLightingEnabled = true
  }

  hasDualRoomLighting(): boolean {
    return this.dualLightingEnabled
  }

  getLightingProfile(profile: BeautyLightingProfile): Lighting | null {
    return profile === 'indoor' ? this.indoorLighting : (this.exteriorLighting ?? this.lighting)
  }

  getLiveRenderState(): BeautyLiveRenderState {
    return {
      rendered: this.liveFrameRendered,
      callDepth: this.liveCallDepth,
      toneMapping: this.liveToneMapping,
      outputColorSpace: this.liveOutputColorSpace,
    }
  }

  getPassContextNode(renderer: WebGPURenderer): ContextNode<unknown> | null {
    if (!this.contextNode) return renderer.contextNode ?? null
    const internal = this as unknown as {
      _getContextNode?: (r: WebGPURenderer) => ContextNode<unknown>
    }
    return internal._getContextNode?.(renderer) ?? this.contextNode
  }

  setOnFirstLiveFrame(callback: (() => void) | null): void {
    this.onFirstLiveFrame = callback
    if (this.liveFrameRendered && callback) {
      this.onFirstLiveFrame = null
      callback()
    }
  }

  enableIndirectAO(strength: Node<'float'> = float(1)) {
    const flags = readExpAbFlags()
    const producers = createAoProducers(this, flags.bentNormal, flags.contactShadows)
    this.producers = producers
    const contact = mix(float(1), producers.visibility, strength.mul(receiverWeight).mul(0.68))
    const prevContext = (this.contextNode?.value as Record<string, unknown> | undefined) ?? {}
    const bentWorld = producers.bentNormalWorld
    const sunContact = producers.sunContact
    this.contextNode = context({
      ...prevContext,
      getAO: (materialAO: Node<'float'> | null, { material }: NodeBuilder) => {
        if (transmitsLight(material)) return materialAO
        return materialAO ? materialAO.mul(contact) : contact
      },
      ...(bentWorld
        ? {
            getBentNormal: ({ material }: NodeBuilder) =>
              transmitsLight(material) ? null : bentWorld,
          }
        : {}),
      ...(sunContact
        ? {
            getSunContact: (toLightWorld: Node<'vec3'>, { material }: NodeBuilder) =>
              transmitsLight(material) ? null : sunContact(toLightWorld),
          }
        : {}),
    })
    return producers.visibility
  }

  override setup(builder: NodeBuilder) {
    if (this.producers) {
      for (const stage of this.producers.stages) stage.setup(builder)
    }
    return super.setup(builder)
  }

  override updateBefore(frame: NodeFrame) {
    const renderer = frame.renderer as WebGPURenderer & { _callDepth?: number }
    if (typeof renderer._callDepth === 'number') {
      this.liveCallDepth = renderer._callDepth + 1
    }
    this.liveToneMapping = renderer.toneMapping
    this.liveOutputColorSpace = renderer.outputColorSpace
    if (this.dualLightingEnabled) {
      this.lighting = hasVisibleRoomShadowSpots(this.scene as Scene | null)
        ? this.indoorLighting
        : this.exteriorLighting
    }
    if (this.producers && this.renderAO) {
      for (const stage of this.producers.stages) stage.updateBefore(frame)
    }
    const result = super.updateBefore(frame)
    if (!this.liveFrameRendered) {
      this.liveFrameRendered = true
      const callback = this.onFirstLiveFrame
      this.onFirstLiveFrame = null
      callback?.()
    }
    return result
  }

  override dispose() {
    if (this.disposed) return
    this.disposed = true
    if (this.producers) {
      for (const stage of this.producers.stages) stage.dispose()
    }
    const lightings = new Set<Lighting>()
    if (this.lighting) lightings.add(this.lighting)
    if (this.exteriorLighting) lightings.add(this.exteriorLighting)
    if (this.indoorLighting) lightings.add(this.indoorLighting)
    for (const lighting of lightings) lighting.dispose()
    this.lighting = null
    this.exteriorLighting = null
    this.indoorLighting = null
    this.dualLightingEnabled = false
    this.onFirstLiveFrame = null
    super.dispose()
  }
}

type PrepassSourceMaterial = Material & {
  flatShading?: boolean
  positionNode?: Node | null
  maskNode?: Node | null
  alphaTestNode?: Node | null
  opacityNode?: Node | null
  isMeshStandardMaterial?: boolean
  isMeshStandardNodeMaterial?: boolean
  geometryNode?: Node | null
  vertexNode?: Node | null
  depthNode?: Node | null
  fragmentNode?: Node | null
  displacementMap?: unknown
  alphaMap?: unknown
  wireframe?: boolean
  map?: unknown
}

type RenderObjectFn = (
  object: any,
  scene: any,
  camera: any,
  geometry: any,
  material: any,
  group: any,
  lightsNode: any,
  clippingContext: any,
  passId?: any,
) => void

type FastPrepassMaterial = NodeMaterial & { flatShading?: boolean }

export class HalfResolutionNormalPass extends PassNode {
  private readonly opaqueMaterials = new Map<Material['side'], NodeMaterial>()
  private readonly fastMaterials = new Map<
    Material,
    { material: FastPrepassMaterial; onDispose: () => void }
  >()
  private activeRenderer: { renderObject: RenderObjectFn } | null = null
  private previousRenderObjectFn: RenderObjectFn | null = null
  private readonly renderPrepassObject: RenderObjectFn = (
    object,
    scene,
    camera,
    geometry,
    material,
    group,
    lightsNode,
    clippingContext,
    passId,
  ) => {
    const effective =
      object?.isMesh && !object.isSkinnedMesh && !object.morphTargetInfluences
        ? this.getFastPrepassMaterial(material as PrepassSourceMaterial)
        : material
    if (this.previousRenderObjectFn) {
      this.previousRenderObjectFn(
        object,
        scene,
        camera,
        geometry,
        effective,
        group,
        lightsNode,
        clippingContext,
        passId,
      )
    } else {
      this.activeRenderer?.renderObject(
        object,
        scene,
        camera,
        geometry,
        effective,
        group,
        lightsNode,
        clippingContext,
        passId,
      )
    }
  }

  constructor(beauty: PassNode) {
    super('color', beauty.scene, beauty.camera, { samples: 0, type: UnsignedByteType })
    if (beauty.getLayers()) this.setLayers(beauty.getLayers())
    this.transparent = false
    // Preserve alpha tests and vertex deformations from the original materials.
    this.lighting = new Lighting()
    this.lighting.enabled = false
    const prepassNormal = Fn((builder: NodeBuilder) =>
      packNormalToRGB(
        builder.material?.userData?.skipPrepassDetail ? normalViewGeometry : normalView,
      ),
    )()
    this.setMRT(mrt({ output: prepassNormal }))
  }

  getFastPrepassMaterial(source: PrepassSourceMaterial): Material {
    const cutout = source.alphaTest > 0 || source.alphaTestNode != null
    if (
      source.wireframe ||
      source.transparent ||
      source.alphaHash ||
      source.alphaToCoverage ||
      source.geometryNode ||
      source.vertexNode ||
      source.displacementMap ||
      source.depthNode ||
      source.fragmentNode ||
      (cutout && !source.opacityNode && (source.map || source.alphaMap))
    )
      return source
    if (
      (source.isMeshStandardMaterial ||
        source.isMeshStandardNodeMaterial ||
        source.constructor === NodeMaterial) &&
      !source.flatShading &&
      !source.positionNode &&
      !source.maskNode &&
      !source.alphaMap &&
      !cutout &&
      source.depthWrite &&
      source.depthTest &&
      source.colorWrite &&
      !source.polygonOffset &&
      !source.stencilWrite &&
      !source.clippingPlanes &&
      source.depthFunc === LessEqualDepth &&
      source.blending === NormalBlending
    ) {
      let shared = this.opaqueMaterials.get(source.side)
      if (!shared) {
        shared = new NodeMaterial()
        shared.name = 'IndirectAO.OpaqueNormals'
        shared.side = source.side
        this.opaqueMaterials.set(source.side, shared)
      }
      return shared
    }
    if (!source.userData.skipPrepassDetail) return source
    let entry = this.fastMaterials.get(source)
    if (!entry) {
      const fast: FastPrepassMaterial = new NodeMaterial()
      fast.name = 'IndirectAO.PrepassFast'
      const onDispose = () => {
        fast.dispose()
        this.fastMaterials.delete(source)
      }
      source.addEventListener('dispose', onDispose)
      entry = { material: fast, onDispose }
      this.fastMaterials.set(source, entry)
    }

    const fast = entry.material
    const needsCutout = source.alphaTest > 0 || source.alphaTestNode != null
    const nextPositionNode = source.positionNode ?? null
    const nextMaskNode = source.maskNode ?? null
    const nextAlphaTest = needsCutout ? source.alphaTest : 0
    const nextAlphaTestNode = needsCutout ? (source.alphaTestNode ?? null) : null
    const nextOpacityNode = needsCutout ? (source.opacityNode ?? null) : null
    const nextFlatShading = Boolean(source.flatShading)
    const structuralChange =
      fast.side !== source.side ||
      Boolean(fast.flatShading) !== nextFlatShading ||
      fast.positionNode !== nextPositionNode ||
      fast.maskNode !== nextMaskNode ||
      fast.alphaTest !== nextAlphaTest ||
      fast.alphaTestNode !== nextAlphaTestNode ||
      fast.opacityNode !== nextOpacityNode

    fast.side = source.side
    fast.flatShading = nextFlatShading
    fast.opacity = source.opacity
    fast.depthWrite = source.depthWrite
    fast.depthTest = source.depthTest
    fast.polygonOffset = source.polygonOffset
    fast.polygonOffsetFactor = source.polygonOffsetFactor
    fast.polygonOffsetUnits = source.polygonOffsetUnits
    fast.clippingPlanes = source.clippingPlanes
    fast.clipIntersection = source.clipIntersection
    fast.clipShadows = source.clipShadows
    fast.positionNode = nextPositionNode as typeof fast.positionNode
    fast.maskNode = nextMaskNode as typeof fast.maskNode
    fast.alphaTest = nextAlphaTest
    fast.alphaTestNode = nextAlphaTestNode as typeof fast.alphaTestNode
    fast.opacityNode = nextOpacityNode as typeof fast.opacityNode
    if (structuralChange) fast.needsUpdate = true
    return fast
  }

  override setup(builder: NodeBuilder) {
    const node = super.setup(builder)
    // PassNode.setup() resets output texture type to renderer.getOutputBufferType() (HalfFloatType).
    // Packed view normals only need 8-bit UNORM (4 B/px instead of 8 B/px).
    this.renderTarget.texture.type = UnsignedByteType
    return node
  }

  override updateBefore(frame: NodeFrame) {
    const renderer = frame.renderer as unknown as {
      getRenderObjectFunction?: () => RenderObjectFn | null
      setRenderObjectFunction?: (fn: RenderObjectFn | null) => void
      renderObject?: RenderObjectFn
    }
    const canOverride =
      typeof renderer?.getRenderObjectFunction === 'function' &&
      typeof renderer?.setRenderObjectFunction === 'function' &&
      typeof renderer?.renderObject === 'function'
    if (!canOverride) {
      return super.updateBefore(frame)
    }
    const previous = renderer.getRenderObjectFunction!() ?? null
    this.activeRenderer = renderer as { renderObject: RenderObjectFn }
    this.previousRenderObjectFn = previous
    renderer.setRenderObjectFunction!(this.renderPrepassObject)
    try {
      return super.updateBefore(frame)
    } finally {
      renderer.setRenderObjectFunction!(previous)
      this.previousRenderObjectFn = null
      this.activeRenderer = null
    }
  }

  override setSize(width: number, height: number) {
    // Match GTAONode.setSize on odd viewports and keep one-pixel viewports renderable.
    super.setSize(Math.max(1, Math.round(width / 2)), Math.max(1, Math.round(height / 2)))
  }

  override dispose() {
    for (const [source, { material, onDispose }] of this.fastMaterials) {
      source.removeEventListener('dispose', onDispose)
      material.dispose()
    }
    this.fastMaterials.clear()
    for (const material of this.opaqueMaterials.values()) material.dispose()
    this.opaqueMaterials.clear()
    this.lighting?.dispose()
    super.dispose()
  }
}

class CombinedAOPass {
  readonly target: RenderTarget
  private readonly material = new NodeMaterial()
  private readonly quad: QuadMesh
  private readonly size = new Vector2()
  private rendererState!: RendererUtils.RendererState
  private readonly combine: () => Node<'vec4'>

  constructor(
    near: ReturnType<typeof gtao> | BentGTAONode,
    broad: ReturnType<typeof gtao> | BentGTAONode,
    depth: ReturnType<typeof texture>,
    camera: Camera,
    includeBentNormal = false,
    normal?: ReturnType<typeof sample>,
  ) {
    this.target = new RenderTarget(1, 1, {
      depthBuffer: false,
      format: includeBentNormal ? RGBAFormat : RedFormat,
    })
    this.target.texture.name = 'IndirectAO.Combined'
    this.material.name = 'IndirectAOCombine'
    this.quad = new QuadMesh(this.material)
    this.quad.name = 'IndirectAOCombineQuad'
    const uvNode = uv()
    const nearTexel = texture(near.getTextureNode().value, uvNode)
    const broadTexel = texture(broad.getTextureNode().value, uvNode)
    const depthAt = createEdgeDepthSampler(depth, camera)
    const farFade = smoothstep(float(0.9994), float(0.9998), depthAt(uvNode))
    this.combine = () => {
      if (!includeBentNormal) {
        const value = mix(nearTexel.r.mul(mix(float(1), broadTexel.r, 0.48)), float(1), farFade)
        return vec4(value, value, value, 1)
      }
      const aoValue = mix(nearTexel.a.mul(mix(float(1), broadTexel.a, 0.48)), float(1), farFade)
      const fallbackNormal: Node<'vec3'> = normal
        ? safeNormalizeVec3((normal.sample(uvNode) as Node<'vec3'>).xyz, vec3(0, 0, 1))
        : vec3(0, 0, 1)
      const nearBent = safeNormalizeVec3(unpackRGBToNormal(nearTexel.rgb), fallbackNormal)
      const broadBent = safeNormalizeVec3(unpackRGBToNormal(broadTexel.rgb), fallbackNormal)
      const blendedBent = safeNormalizeVec3(mix(nearBent, broadBent, 0.48), fallbackNormal)
      const finalBent = safeNormalizeVec3(mix(blendedBent, fallbackNormal, farFade), fallbackNormal)
      return vec4(packNormalToRGB(finalBent), aoValue)
    }
    this.material.fragmentNode = this.combine()
  }

  setup(builder: NodeBuilder) {
    const sharedContext = (
      builder as unknown as { getSharedContext?: () => object } | undefined
    )?.getSharedContext?.()
    if (sharedContext) this.material.contextNode = context(sharedContext)
    this.material.fragmentNode = this.combine()
    this.material.needsUpdate = true
  }

  updateBefore(frame: NodeFrame) {
    const renderer = frame.renderer as never
    this.rendererState = RendererUtils.resetRendererState(renderer, this.rendererState)
    const size = (
      frame.renderer as { getDrawingBufferSize: (out: Vector2) => Vector2 }
    ).getDrawingBufferSize(this.size)
    this.target.setSize(
      Math.max(1, Math.round(size.width / 2)),
      Math.max(1, Math.round(size.height / 2)),
    )
    this.quad.material = this.material
    ;(
      frame.renderer as {
        setClearColor: (color: number, alpha: number) => void
        setRenderTarget: (rt: RenderTarget) => void
      }
    ).setClearColor(0xffffff, 1)
    ;(
      frame.renderer as {
        setRenderTarget: (rt: RenderTarget) => void
      }
    ).setRenderTarget(this.target)
    this.quad.render(renderer)
    RendererUtils.restoreRendererState(renderer, this.rendererState)
  }

  dispose() {
    this.target.dispose()
    this.material.dispose()
  }
}

function createAoProducers(beauty: PassNode, useBentNormal = false, useContactShadows = false) {
  const prePass = new HalfResolutionNormalPass(beauty)
  const depthTex = prePass.getTexture('depth')
  const depth = texture(depthTex)
  const packed = texture(prePass.getTexture('output'))
  const normal = sample((sampleUv) =>
    unpackRGBToNormal(useBentNormal ? packed.sample(sampleUv).rgb : packed.sample(sampleUv)),
  )
  const makeStage = (radius: number, thickness: number, samples: number) => {
    const stage = useBentNormal
      ? new BentGTAONode(depth, normal, beauty.camera)
      : gtao(depth, normal, beauty.camera)
    stage.radius.value = radius
    stage.thickness.value = thickness
    stage.samples.value = samples
    stage.resolutionScale = 0.5
    return stage
  }
  const near = makeStage(0.24, 0.72, 9)
  const broad = makeStage(1.15, 1.6, 6)
  // Combine dual-scale GTAO + distance fade into one half-res texture so opaque
  // materials bind 1 AO texture instead of 3 (stays within WebGPU's 16-texture floor).
  const combined = new CombinedAOPass(near, broad, depth, beauty.camera, useBentNormal, normal)
  const combinedTexel = useBentNormal
    ? texture(combined.target.texture, screenUV).level(int(0))
    : texture(combined.target.texture, screenUV)
  const bentView = useBentNormal ? unpackRGBToNormal(combinedTexel.rgb) : null
  const bentWorld = bentView
    ? normalizeSafeBentWorld(cameraWorldMatrix.mul(vec4(bentView, 0)).xyz, normalWorld)
    : null
  const sunContact = useContactShadows && depthTex ? createSunContactNode(depthTex) : null
  return {
    stages: [prePass, near, broad, combined],
    visibility: useBentNormal ? combinedTexel.a : combinedTexel.r,
    bentNormalWorld: bentWorld,
    sunContact,
  }
}

/** Fade over civil twilight. Full strength adds at most 1.15 red sRGB code values. */
export function blueHourGain(elevation = 0) {
  if (!Number.isFinite(elevation)) return 0
  const t = Math.min(1, Math.max(0, -elevation / 6))
  return 0.1 * t * t * (3 - 2 * t)
}

export const SHADOW_CEILING = 0.18
export function warmDisplayShadows(rgb: Node<'vec3'>, gain: Node<'float'>) {
  const peak = rgb.r.max(rgb.g).max(rgb.b)
  const weight = peak.div(SHADOW_CEILING).oneMinus().clamp().mul(gain)
  return rgb.add(rgb.mul(vec3(1, 0.72, 0.48)).mul(weight))
}
