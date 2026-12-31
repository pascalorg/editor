import {
  type Camera,
  HalfFloatType,
  LessEqualDepth,
  type Light,
  type Material,
  Matrix4,
  type Mesh,
  NormalBlending,
  RGBAFormat,
  type Scene,
  type ToneMapping,
} from 'three'
import GTAONode, { ao as gtao } from 'three/addons/tsl/display/GTAONode.js'
import {
  cameraWorldMatrix,
  context,
  diffuseColor,
  dot,
  Fn,
  float,
  getScreenPositionFromClip,
  getViewPosition,
  int,
  mix,
  mrt,
  normalView,
  normalViewGeometry,
  normalWorld,
  normalWorldGeometry,
  output,
  positionWorld,
  property,
  renderGroup,
  sample,
  screenSize,
  screenUV,
  select,
  smoothstep,
  texture,
  uniform,
  uv,
  vec2,
  vec3,
  vec4,
  velocity,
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
  type TextureNode,
  type UniformNode,
  UnsignedByteType,
  Vector2,
  type WebGPURenderer,
} from 'three/webgpu'
import { type DrawObserver, observeRetainedDraws } from '../../engine/static-render-retained-draw'
import { type BeautyRenderHook, setActiveBeautyRenderHook } from '../beauty-pass-hook'
import { drawsWhole } from '../deferred-programs'
import { importedUnlitMaterial } from '../gltf-unlit'
import { createEdgeDepthSampler } from '../ink-edges'
import { installDaylightContextCompat } from '../three-internals'
import { packNormalToRGB, unpackRGBToNormal } from '../tsl-compat'
import {
  BentGTAONode,
  createSunContactNode,
  normalizeSafeBentWorld,
  safeNormalizeVec3,
} from './bent-ao'
import { readExpAbFlags } from './exp-ab-flags'
import {
  type CameraLike,
  cameraKey,
  combineKeys,
  DrawSignature,
  historyState,
  isCameraCut,
  recordAOEvent,
} from './frame-history'
import { glossyF0, glossyIndirect, glossyRoughness } from './glossy-lobe'
import { creaseHue } from './room-bounce'
import {
  type BeautyLightingProfile,
  type BeautyLiveRenderState,
  type BeautyScenePass,
  hasVisibleRoomShadowSpots,
} from './room-shadow-lighting'
import { daylightRooms } from './rooms'
import { daylightUniforms } from './runtime'
import { isConstrainedSamplerBackend } from './sampler-budget'
import { aoHistoryTexel, creaseBounce, historyMatch, readHistoryAo } from './ultra-ao-history'

function transmitsLight(material: NodeBuilder['material']) {
  const glass = material as typeof material & { transmission?: number; transmissionNode?: Node }
  return material.transparent || (glass.transmission ?? 0) > 0 || !!glass.transmissionNode
}

// The imported-unlit marker is per material and is absent from Three's shader cache key.
const receiverWeight = uniform(1).onObjectUpdate(({ material }) =>
  importedUnlitMaterial(material) ? 0 : 1,
)

const indirectDiffuse = property('vec3', 'contactIndirectDiffuse')
const indirectSpecular = property('vec3', 'reflectionIndirectSpecular')
const keyLight = property('vec3', 'contactKeyLight')

/** Fraction of blocked indirect diffuse returned by the sky, in linear RGB. */
export const CONTACT_SKY_BOUNCE = vec3(0, 0.014, 0.084)

/** Ultra shades contacts here. High and Medium carry the same indirect
 * diffuse term through the beauty MRT for their later contact pass. */
class CaptureLights extends LightsNode {
  constructor(private readonly sun?: Node<'vec3'>) {
    super()
  }

  override setupDirectLight(...args: Parameters<LightsNode['setupDirectLight']>) {
    const [builder, lightNode, data] = args
    const light = (lightNode as Node & { light?: { isDirectionalLight?: boolean } }).light
    if (!this.sun || !light?.isDirectionalLight || transmitsLight(builder.material))
      return super.setupDirectLight(...args)

    // Snapshot the directional increment only. Room spots, practicals and the
    // underground fill must not receive the sun's screen-space shadow.
    const { reflectedLight } = builder.context as {
      reflectedLight: { directDiffuse: Node<'vec3'>; directSpecular: Node<'vec3'> }
    }
    const direct = () => reflectedLight.directDiffuse.add(reflectedLight.directSpecular)
    const before = direct().toVar()
    super.setupDirectLight(...args)
    const aligned = dot(data.lightDirection as Node<'vec3'>, this.sun).greaterThan(0.999)
    keyLight.addAssign(aligned.select(direct().sub(before), vec3(0)))
  }

  override setup(builder: NodeBuilder) {
    // LightingContextNode supplies these vec3 nodes. The base NodeBuilder types erase their types.
    const { reflectedLight, contactVisibility, creaseBounces, getRoomBounce, getSkyEnclosure } =
      builder.context as {
        contactVisibility?: Node<'float'>
        creaseBounces?: boolean
        getRoomBounce?: (builder: NodeBuilder) => Node<'vec3'> | null
        getSkyEnclosure?: (builder: NodeBuilder) => Node<'float'> | null
        reflectedLight?: { indirectDiffuse: Node<'vec3'>; indirectSpecular: Node<'vec3'> }
      }
    const term = reflectedLight?.indirectDiffuse
    const reflections = builder.renderer.getMRT()?.has('reflection')
    const outgoing = super.setup(builder) as Node<'vec3'> | null
    if (!outgoing || !term || transmitsLight(builder.material)) return outgoing
    return Fn(() => {
      const lit = vec3().toVar()
      lit.assign(outgoing)
      if (reflections && reflectedLight)
        indirectSpecular.assign(glossyIndirect(builder, reflectedLight.indirectSpecular))
      if (contactVisibility) {
        // r187 has already multiplied indirectDiffuse by authored AO × contact.
        // Restore only the sky share of contact loss, leaving Lagarde specular,
        // direct light and emissives untouched. Contact is at least 1 − 0.68.
        // A lamp-lit room has no sky to give back: its creases would turn blue-grey.
        const lost = contactVisibility.oneMinus().div(contactVisibility.max(1e-4))
        const sky = daylightUniforms.ultraNightGlow.oneMinus()
        const returned = term.mul(CONTACT_SKY_BOUNCE).mul(sky).mul(lost)
        if (!creaseBounces) return lit.add(returned)
        const albedo = diffuseColor.rgb.clamp()
        lit.addAssign(term.mul(creaseBounce(contactVisibility, albedo).sub(1)))
        // The shade of the lamps has its own hue (see `shadeLamps`).
        const bounce = getRoomBounce?.(builder)
        if (bounce) lit.addAssign(creaseHue(term, albedo, contactVisibility, bounce).mul(sky))
        // A room gives back its own light, not that of the sky.
        return lit.add(returned.mul(getSkyEnclosure?.(builder) ?? 1))
      }
      indirectDiffuse.assign(term)
      return lit
    })()
  }
}

class CaptureLighting extends Lighting {
  constructor(private readonly sun?: Node<'vec3'>) {
    super()
  }

  clone(): CaptureLighting {
    return new CaptureLighting(this.sun)
  }

  override createNode(lights: Light[] = []) {
    return new CaptureLights(this.sun).setLights(lights)
  }
}

export function indirectDiffuseAttachment(pass: PassNode) {
  pass.lighting ??= new CaptureLighting()
  return vec4(indirectDiffuse.mul(receiverWeight), diffuseColor.a)
}

/** Sentinel stored in `reflection.a` (RGBA16F) when a pixel is NOT an opaque PBR receiver.
 * Chosen large enough that even 0.5%-opacity transparent glazing blended over roughness 0
 * produces > 1.05, allowing strict glass/transparent/unlit rejection within the 28 B/px MRT. */
export const NON_RECEIVER_ROUGHNESS_SENTINEL = 256

/** Two RG8 attachments carry the key's share of each HDR channel plus the
 * bloom eligibility bit. Nonzero bloom codes also carry scalar Schlick F0.
 * A separate unblended reflection target leaves normal alpha for coverage and
 * encodes receiver eligibility via `reflection.a <= 1.0` vs sentinel `256`. */
export function daylightDetailAttachments(
  pass: PassNode,
  sun: Node<'vec3'> | undefined,
  bloom: Node<'float'>,
  reflections: boolean,
) {
  pass.lighting = new CaptureLighting(sun)
  const receiver = Fn((builder: NodeBuilder) => {
    const m = builder.material as PrepassSourceMaterial
    return (m.isMeshStandardMaterial || m.isMeshStandardNodeMaterial) &&
      m.depthWrite &&
      m.blending === NormalBlending &&
      // A mirror already draws its own reflection.
      !m.userData.isPlanarMirror &&
      !transmitsLight(builder.material)
      ? receiverWeight.mul(bloom)
      : float(0)
  })()
  const share = keyLight.div(output.rgb.max(1e-5)).saturate().mul(receiver)
  const surface = vec2(
    sun ? share.b : float(0),
    reflections
      ? glossyF0()
          .max(1 / 255)
          .mul(bloom)
      : bloom,
  )
  return {
    ...(sun ? { keyRG: share.rg } : {}),
    surface,
    ...(reflections
      ? {
          reflection: vec4(
            indirectSpecular,
            receiver
              .greaterThan(0)
              .select(glossyRoughness(), float(NON_RECEIVER_ROUGHNESS_SENTINEL)),
          ),
        }
      : {}),
  }
}

const ULTRA_TRACE_PIXELS = 960 * 600

// Use the physical buffer (already includes DPR). r187 rounds each axis, so
// rounding both up at the area limit can otherwise exceed the trace budget.
function ultraTraceScale(width: number, height: number) {
  const scale = Math.min(0.5, Math.sqrt(ULTRA_TRACE_PIXELS / (width * height)))
  const w = width * scale
  const h = height * scale
  if (Math.round(w) * Math.round(h) <= ULTRA_TRACE_PIXELS) return scale
  return Math.min(Math.floor(w) / width, Math.floor(h) / height)
}

export type IndirectAOOptions = {
  /** Viewports know the backend when choosing whether to allocate a contact prepass. */
  renderer?: NodeBuilder['renderer']

  /**
   * The pass renders consecutive viewport frames (not one-off captures), so AO may come from
   * frame history: with default flags the dual-radius GTAO runs on the previous frame's beauty
   * depth (0 extra scene draws), and every producer is skipped while camera and draws are idle.
   * Snapshots leave this off and keep the exact same-frame half-resolution prepass.
   */
  frameHistory?: boolean
  /** Seed invalid depth before presenting a viewport frame, including on-demand single draws. */
  primeHistory?: boolean
}

export { cameraKey, DrawSignature, isCameraCut } from './frame-history'

type RenderedCamera = {
  world: Matrix4
  view: Matrix4
  proj: Matrix4
  projInv: Matrix4
  near: number
  far: number
}

const makeRenderedCamera = (): RenderedCamera => ({
  world: new Matrix4(),
  view: new Matrix4(),
  proj: new Matrix4(),
  projInv: new Matrix4(),
  near: 0,
  far: 0,
})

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
  /** The viewport resolves aerial scattering once from beauty depth. */
  compositeFog = false
  /** A post-only normal attachment does not belong to the AO history key. */
  reconstructAoNormals = false
  /** Draws/frames tracked for idle skipping (viewport `frameHistory` only). */
  private trackDraws = false
  private readonly drawSignature = new DrawSignature()
  private trackNormals = false
  private lastDrawSignature = Number.NaN
  /** Camera + draws + size of the last beauty render (the depth the next frame's history reads). */
  private renderedKey = Number.NaN
  private hasRendered = false
  private readonly rendered = makeRenderedCamera()
  /** Key of the inputs the current AO textures were produced from. */
  private aoSourceKey = Number.NaN
  private readonly aoSourceWorld = new Matrix4()
  private readonly swapped = makeRenderedCamera()
  private beautyRenderer: { renderObject: RenderObjectFn } | null = null
  private readonly beautyHook: BeautyRenderHook<RenderObjectFn> = {
    hook: null,
    scene: this.scene,
    camera: this.camera,
    target: this.renderTarget,
    previous: null,
  }
  // A recorded draw calls renderBeautyObject once, a replay never does. Hash static
  // candidates in projection order so both renders of an Ultra prime see the same depth.
  private readonly projected = new WeakMap<object, number>()
  private projection = 0
  private readonly trackProjected = (object: object) => {
    const mesh = object as Mesh
    this.projected.set(mesh, this.projection)
    const material = mesh.material as Material
    if (this.trackNormals || material.depthWrite !== false)
      this.drawSignature.add(mesh, mesh.geometry, material)
  }
  private readonly trackDrawn: DrawObserver = (object, camera, geometry, material, group) => {
    // WebGPU fills the indirect prefix during submission, after onBeforeRender.
    if (
      (!camera || camera === this.camera) &&
      object &&
      geometry &&
      material &&
      (this.trackNormals || material.depthWrite !== false) &&
      this.projected.get(object) !== this.projection
    )
      this.drawSignature.add(object, geometry, material, group)
  }
  private readonly renderBeautyObject = observeRetainedDraws<RenderObjectFn>(
    (object, scene, camera, geometry, material, group, lightsNode, clippingContext, passId) => {
      // Keep Three's nine-argument draw hook allocation-free, including batched draws.
      const draw = this.beautyHook.previous ?? this.beautyRenderer?.renderObject
      draw?.call(
        this.beautyRenderer,
        object,
        scene,
        camera,
        geometry,
        material,
        group,
        lightsNode,
        clippingContext,
        passId,
      )
      this.trackDrawn(object, camera, geometry, material, group)
    },
    this.trackDrawn,
  )
  private stageRenderer: unknown
  private historyOwner: unknown
  private depthRevision = 0
  private historyGeneration = 0
  private primeHistory = false
  private movingViewport = false

  setViewportMotion(moving: boolean, captureActive: boolean) {
    this.movingViewport = moving && !captureActive
  }

  get contentKey() {
    return this.renderedKey
  }

  get generation() {
    return this.historyGeneration
  }

  trackBeautyDraws() {
    this.trackDraws = true
  }

  private checkHistory(frame: NodeFrame) {
    const state = historyState(this.camera)
    const revision = state?.depthRevision ?? 0
    const size = frame.renderer!.getDrawingBufferSize(_drawingBufferSize)
    const scale = this.getResolutionScale()
    const resized =
      Math.floor(size.width * scale) !== this.renderTarget.width ||
      Math.floor(size.height * scale) !== this.renderTarget.height
    // Only the two Ultra viewport traces change resolution. Keep beauty, the
    // depth/normal history used at full resolution, and captures independent.
    if (this.producers && (resized || !this.hasRendered)) {
      const traceScale = ultraTraceScale(size.width, size.height)
      for (const stage of this.producers.stages) {
        if (stage instanceof GTAONode || stage instanceof BentGTAONode) {
          stage.resolutionScale = traceScale
        }
      }
    }
    let reason: string | undefined
    if (this.historyOwner !== frame.renderer) reason = this.historyOwner ? 'renderer' : 'initial'
    else if (resized) reason = 'resize'
    else if (this.hasRendered && isCameraCut(this.rendered.world, this.camera.matrixWorld))
      reason = 'cut'
    else if (revision !== this.depthRevision) reason = state?.depthReason ?? 'content'
    // Compiler publications bump geometryRevision even when the changed asset
    // is off screen. Compare this draw before discarding valid viewport depth.
    // Unknown/deforming geometry and multiple pending reasons fail closed.
    const verifyDraws =
      reason === 'content' &&
      revision === this.depthRevision + 1 &&
      this.hasRendered &&
      Number.isFinite(this.lastDrawSignature) &&
      (!this.producers || (this.producers.history && this.primeHistory && this.renderAO))
    if (reason && !verifyDraws) {
      if (this.hasRendered) recordAOEvent(this.camera, 'invalidations', reason)
      this.hasRendered = false
      this.aoSourceKey = this.renderedKey = this.lastDrawSignature = Number.NaN
      this.historyGeneration++
    }
    this.depthRevision = revision
    this.historyOwner = frame.renderer
    return verifyDraws
  }

  /** Producer frames skipped because camera and draws were idle (diagnostics/tests). */
  aoSkippedFrames = 0

  isDisposed(): boolean {
    return this.disposed
  }

  /** Retain exterior (0-spot) and indoor (3-spot) Lighting instances on the pass's concrete class.
   * `shared`: the spots never leave the scene, and one instance serves both. */
  enableRetainedRoomLighting(shared = false): void {
    if (this.dualLightingEnabled) return
    const current = this.lighting ?? new Lighting()
    this.exteriorLighting = current
    this.indoorLighting = shared
      ? current
      : current instanceof CaptureLighting
        ? current.clone()
        : new (current.constructor as new () => Lighting)()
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

  enableIndirectAO(strength: Node<'float'> = float(1), options: IndirectAOOptions = {}) {
    const flags = readExpAbFlags()
    const producers = createAoProducers(this, {
      useBentNormal: flags.bentNormal,
      useContactShadows:
        flags.contactShadows &&
        (!options.renderer || !isConstrainedSamplerBackend(options.renderer)),
      frameHistory: options.frameHistory === true,
    })
    this.stageRenderer = null
    this.producers = producers
    this.primeHistory = options.primeHistory === true
    this.trackDraws = options.frameHistory === true
    const contact = mix(
      float(1),
      producers.materialVisibility,
      strength.mul(receiverWeight).mul(0.68),
    ).toVar('contactVisibility')
    const prevContext = (this.contextNode?.value as Record<string, unknown> | undefined) ?? {}
    // Both snapshots and the viewport install the daylight room context first.
    const daylight = typeof prevContext.getSkyEnclosure === 'function'
    if (daylight) this.lighting ??= new CaptureLighting()
    const bentWorld = producers.bentNormalWorld
    const sunContact = producers.sunContact
    installDaylightContextCompat(
      NodeMaterial.prototype as unknown as Parameters<typeof installDaylightContextCompat>[0],
    )
    this.contextNode = context({
      ...prevContext,
      ...(daylight ? { contactVisibility: contact } : {}),
      // The Ultra viewport alone: High, Medium and snapshots keep their light as it is.
      ...(daylight && producers.history ? { creaseBounces: true, lowRoomFill: true } : {}),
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
            // Bent normals share the combined AO texture. Sun contact would also bind depth.
            getSunContact: (toLightWorld: Node<'vec3'>, { material, renderer }: NodeBuilder) =>
              transmitsLight(material) || (renderer && isConstrainedSamplerBackend(renderer))
                ? null
                : sunContact(toLightWorld),
          }
        : {}),
    })
    return producers.visibility
  }

  override setup(builder: NodeBuilder) {
    // Distinct post builders can visit this pass on the same renderer. Producer quads own
    // their shader graphs and targets, independent of the consumer's composite.
    if (this.producers && this.stageRenderer !== builder.renderer) {
      for (const stage of this.producers.stages) stage.setup(builder)
      this.stageRenderer = builder.renderer
    }
    return super.setup(builder)
  }

  /** Whether this pass reads AO from the previous frame's beauty depth (no prepass). */
  get usesFrameHistory(): boolean {
    return this.producers?.history != null
  }

  /** Optional diagnostic AOV. 0 accepted, 1 missing history, 2 off-screen, 3 depth,
   * 4 normal, 5 velocity. No extra attachment in the production pass. */
  get aoRejectionNode() {
    return this.producers?.history?.rejection ?? null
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
    const verifyDraws = this.trackDraws && this.checkHistory(frame)
    const previousDraws = this.lastDrawSignature
    const producers = this.producers
    if (producers && this.renderAO) {
      if (producers.history) this.updateHistoryProducers(frame, producers)
      else this.updatePrepassProducers(frame, producers)
    } else {
      // Toggled off: the next enabled frame must rebuild every AO texture.
      this.aoSourceKey = Number.NaN
      if (producers?.history) producers.history.valid.value = 0
    }
    let result = this.renderBeauty(frame)
    if (verifyDraws && this.lastDrawSignature !== previousDraws) {
      this.historyGeneration++
      recordAOEvent(this.camera, 'invalidations', 'content')
      // High reads the new depth afterwards. Ultra can use the draw we just
      // submitted as its prime, so even a real edit still costs only two draws.
      if (producers?.history) {
        this.aoSourceKey = Number.NaN
        this.updateHistoryProducers(frame, producers, true)
        result = this.renderBeauty(frame)
      }
    }
    if (!this.liveFrameRendered) {
      this.liveFrameRendered = true
      const callback = this.onFirstLiveFrame
      this.onFirstLiveFrame = null
      callback?.()
    }
    return result
  }

  private updatePrepassProducers(
    frame: NodeFrame,
    producers: ReturnType<typeof createAoProducers>,
  ) {
    if (this.trackDraws) {
      const size = (
        frame.renderer as { getDrawingBufferSize: (out: Vector2) => Vector2 }
      ).getDrawingBufferSize(_drawingBufferSize)
      // Camera of THIS frame + draws of the last beauty render: an edit landing between two
      // frames reaches the cached prepass one frame late, then redraws it.
      const key = combineKeys(
        cameraKey(this.camera as CameraLike, size.width, size.height),
        this.lastDrawSignature,
      )
      if (key === this.aoSourceKey) {
        this.aoSkippedFrames++
        return
      }
      this.aoSourceKey = key
    }
    const whole = drawsWhole(() => {
      for (const stage of producers.stages) stage.updateBefore(frame)
    })
    if (!whole) this.aoSourceKey = Number.NaN
  }

  private updateHistoryProducers(
    frame: NodeFrame,
    producers: ReturnType<typeof createAoProducers>,
    seeded = false,
  ) {
    const history = producers.history!
    const fresh = seeded || !this.hasRendered
    if (fresh) {
      history.valid.value = 0
      if (!this.primeHistory) {
        recordAOEvent(this.camera, 'rejections', 'missingDepth')
        return
      }
      // The first beauty is private to the pass. It seeds depth at the exact current
      // jitter and pose. Only the second, contact-lit beauty reaches TRAA and capture.
      if (!seeded) this.renderBeauty(frame)
      recordAOEvent(this.camera, 'primes', 'missingDepth')
    }
    // Only a full result can enter the idle cache. A settle or capture immediately
    // restores both radii, even when its depth key matches a paced frame.
    if (this.renderedKey === this.aoSourceKey && !history.reuseBroad.value) {
      this.aoSkippedFrames++
    } else {
      // GTAO reconstructs view positions with the projection the depth was rendered with
      // (incl. TRAA jitter), so swap it in for the producer quads only.
      const camera = this.camera as CameraLike
      copyRenderedCamera(this.swapped, camera)
      applyRenderedCamera(camera, this.rendered)
      // r187 bakes sample counts into GTAO loops. Alternate the broad draw instead:
      // on a reuse frame the last AO source is exactly the last broad source.
      const reuse = this.movingViewport && history.valid.value !== 0 && !history.reuseBroad.value
      history.reuseBroad.value = reuse
      if (reuse) {
        history.broadClip.value
          .multiplyMatrices(history.proj.value, history.view.value)
          .multiply(this.rendered.world)
      }
      let whole = false
      try {
        whole = drawsWhole(() => {
          for (const stage of producers.stages) {
            if (!reuse || stage !== history.broad) stage.updateBefore(frame)
          }
        })
      } finally {
        applyRenderedCamera(camera, this.swapped)
      }
      this.aoSourceKey = whole ? this.renderedKey : Number.NaN
      this.aoSourceWorld.copy(this.rendered.world)
      history.view.value.copy(this.rendered.view)
      history.proj.value.copy(this.rendered.proj)
    }
    if (isCameraCut(this.aoSourceWorld, this.camera.matrixWorld)) {
      history.valid.value = 0
      recordAOEvent(this.camera, 'rejections', 'cut')
    } else history.valid.value = fresh ? 2 : 1
  }

  private renderBeauty(frame: NodeFrame) {
    const renderer = frame.renderer as unknown as {
      getRenderObjectFunction?: () => RenderObjectFn | null
      setRenderObjectFunction?: (fn: RenderObjectFn | null) => void
      renderObject?: RenderObjectFn
      getDrawingBufferSize?: (out: Vector2) => Vector2
    }
    const previous = renderer?.getRenderObjectFunction?.() ?? null
    if (!this.trackDraws) return this.drawBeauty(frame, previous, previous)
    const canHook =
      typeof renderer?.getRenderObjectFunction === 'function' &&
      typeof renderer?.setRenderObjectFunction === 'function' &&
      typeof renderer?.renderObject === 'function'
    const mrt = this.getMRT() as { outputNodes?: Record<string, unknown> } | null
    // Only the depth-only producers can safely ignore non-depth-writing
    // overlays. A normal MRT or independent prepass can still see them.
    this.trackNormals =
      (!this.reconstructAoNormals && Boolean(mrt?.outputNodes?.normal)) ||
      Boolean(this.producers && !this.producers.history)
    this.drawSignature.begin(this.trackNormals)
    let result: ReturnType<PassNode['updateBefore']>
    if (canHook) {
      this.beautyRenderer = renderer as { renderObject: RenderObjectFn }
      renderer.setRenderObjectFunction!(this.renderBeautyObject)
      try {
        result = this.drawBeauty(frame, this.renderBeautyObject, previous)
      } finally {
        renderer.setRenderObjectFunction!(previous)
        this.beautyRenderer = null
      }
      this.lastDrawSignature = this.drawSignature.end()
    } else {
      result = super.updateBefore(frame)
      this.lastDrawSignature = Number.NaN
    }
    const camera = this.camera as CameraLike
    copyRenderedCamera(this.rendered, camera)
    this.renderedKey = combineKeys(
      cameraKey(camera, this.renderTarget.width, this.renderTarget.height),
      this.lastDrawSignature,
    )
    this.hasRendered = true
    return result
  }

  private drawBeauty(
    frame: NodeFrame,
    hook: RenderObjectFn | null,
    previous: RenderObjectFn | null,
  ) {
    const scope = this.beautyHook
    scope.scene = this.scene
    scope.camera = this.camera
    scope.target = this.renderTarget
    this.projection++
    scope.trackProjected = this.trackDraws ? this.trackProjected : undefined
    scope.hook = hook
    scope.previous = previous
    const outer = setActiveBeautyRenderHook(scope)
    const scene = this.scene as Scene
    const fog = scene.fogNode
    if (this.compositeFog) scene.fogNode = null
    const rendererFrame =
      (frame.renderer as unknown as { info?: { frame?: number; render?: { frame?: number } } })
        ?.info?.frame ??
      (frame as unknown as { frameId?: number }).frameId ??
      (frame.renderer as unknown as { info?: { render?: { frame?: number } } })?.info?.render
        ?.frame ??
      0
    try {
      const result = super.updateBefore(frame)
      daylightRooms.recordConsumedLighting(rendererFrame)
      return result
    } finally {
      if (this.compositeFog) scene.fogNode = fog
      setActiveBeautyRenderHook(outer)
      scope.hook = scope.previous = null
    }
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

/** High/Medium run after beauty, so the current draw list is already available here. */
export class ContactAO extends GTAONode {
  private lastKey = Number.NaN
  private generation = -1
  private setupRenderer: unknown
  constructor(
    private readonly beauty: IndirectAOScenePass,
    depth: Node,
    normal: Node | null,
  ) {
    super(depth, normal as Node, beauty.camera)
    beauty.trackBeautyDraws()
    this.radius.value = 0.35
    this.thickness.value = 0.85
    this.samples.value = 16
    this.resolutionScale = 0.5
  }

  override setup(builder: NodeBuilder) {
    if (this.setupRenderer === builder.renderer) return this.getTextureNode()
    const result = super.setup(builder)
    this.setupRenderer = builder.renderer
    return result
  }

  override updateBefore(frame: NodeFrame): boolean | undefined {
    if (
      this.lastKey === this.beauty.contentKey &&
      this.generation === this.beauty.generation &&
      !this.useTemporalFiltering
    ) {
      this.beauty.aoSkippedFrames++
      return
    }
    const whole = drawsWhole(() => super.updateBefore(frame))
    this.lastKey = whole ? this.beauty.contentKey : Number.NaN
    this.generation = this.beauty.generation
  }
}

const _drawingBufferSize = new Vector2()

function copyRenderedCamera(out: RenderedCamera, camera: CameraLike) {
  out.world.copy(camera.matrixWorld)
  out.view.copy(camera.matrixWorldInverse)
  out.proj.copy(camera.projectionMatrix)
  out.projInv.copy(camera.projectionMatrixInverse)
  out.near = camera.near ?? 0
  out.far = camera.far ?? 0
}

/** Restores projection + clip planes only; world/view matrices stay the live camera's. */
function applyRenderedCamera(camera: CameraLike, from: RenderedCamera) {
  camera.projectionMatrix.copy(from.proj)
  camera.projectionMatrixInverse.copy(from.projInv)
  if (typeof camera.near === 'number') camera.near = from.near
  if (typeof camera.far === 'number') camera.far = from.far
}

type PrepassSourceMaterial = Material & {
  flatShading?: boolean
  positionNode?: Node | null
  maskNode?: Node | null
  alphaTestNode?: Node | null
  opacityNode?: Node | null
  isMeshStandardMaterial?: boolean
  isMeshStandardNodeMaterial?: boolean
  isMeshLambertMaterial?: boolean
  isMeshLambertNodeMaterial?: boolean
  isMeshBasicMaterial?: boolean
  isMeshBasicNodeMaterial?: boolean
  isMeshPhongMaterial?: boolean
  isMeshPhongNodeMaterial?: boolean
  geometryNode?: Node | null
  vertexNode?: Node | null
  depthNode?: Node | null
  fragmentNode?: Node | null
  displacementMap?: unknown
  normalMap?: unknown
  bumpMap?: unknown
  normalNode?: Node | null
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
    // Surface detail feeds the packed `normalView` the GTAO stages read: the plain shared
    // material would flatten normal/bump-mapped and node-normal surfaces to their geometry.
    const surfaceDetail = Boolean(source.normalMap || source.bumpMap || source.normalNode)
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
        source.isMeshLambertMaterial ||
        source.isMeshLambertNodeMaterial ||
        source.isMeshBasicMaterial ||
        source.isMeshBasicNodeMaterial ||
        source.isMeshPhongMaterial ||
        source.isMeshPhongNodeMaterial ||
        source.constructor === NodeMaterial) &&
      !source.flatShading &&
      !surfaceDetail &&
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
    history?: AoHistory,
  ) {
    this.target = new RenderTarget(1, 1, {
      depthBuffer: false,
      format: includeBentNormal || history ? RGBAFormat : RedFormat,
      type: history ? HalfFloatType : UnsignedByteType,
    })
    this.target.texture.name = 'IndirectAO.Combined'
    this.material.name = 'IndirectAOCombine'
    this.quad = new QuadMesh(this.material)
    this.quad.name = 'IndirectAOCombineQuad'
    const uvNode = uv()
    const nearTexel = texture(near.getTextureNode().value, uvNode)
    const broadTexel = texture(broad.getTextureNode().value, uvNode)
    // Far fade and reprojection need exactly the same texel. Keep the
    // reconstruction outside the alternate-frame broad sampling branch.
    const rawDepth = depth.sample(uvNode)
    this.combine = Fn((builder: NodeBuilder) => {
      const depthAt = createEdgeDepthSampler(
        sample(() => rawDepth),
        camera,
        builder.renderer.reversedDepthBuffer,
      )
      const farFade = smoothstep(float(0.9994), float(0.9998), depthAt(uvNode))
      if (!includeBentNormal) {
        const visibility = (broadAO: Node<'float'>) =>
          mix(nearTexel.r.mul(mix(float(1), broadAO, 0.48)), float(1), farFade)
        if (!history) {
          const value = visibility(broadTexel.r)
          return vec4(value, value, value, 1)
        }
        // Keep the source surface with AO, never sample the depth attachment being written
        // by beauty.
        const inverse = uniform(camera.projectionMatrixInverse)
        const position = getViewPosition(screenUV, rawDepth, inverse)
        // Map the current depth surface into the prior broad texture, including
        // both frames' jitter. Newly exposed borders have no broad occlusion.
        const clip = history.broadClip.mul(vec4(position, 1))
        const previousUv = getScreenPositionFromClip(clip)
        const inside = clip.w
          .greaterThan(0)
          .and(previousUv.greaterThanEqual(vec2(0)).all())
          .and(previousUv.lessThanEqual(vec2(1)).all())
        return aoHistoryTexel({
          depth: depth as TextureNode,
          near: nearTexel as TextureNode,
          broad: broadTexel as TextureNode,
          broadUv: select(history.reuseBroad, previousUv, screenUV),
          broadKnown: history.reuseBroad.not().or(inside),
          fade: farFade,
          inverse,
          perspective: (camera as { isOrthographicCamera?: boolean }).isOrthographicCamera !== true,
          authored: normal ? safeNormalizeVec3(normal.sample(uvNode), vec3(0, 0, 1)) : null,
        })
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
    })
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
    const renderer = frame.renderer!
    this.rendererState = RendererUtils.resetRendererState(renderer, this.rendererState)
    try {
      const size = renderer.getDrawingBufferSize(this.size)
      this.target.setSize(
        Math.max(1, Math.round(size.width / 2)),
        Math.max(1, Math.round(size.height / 2)),
      )
      this.quad.material = this.material
      renderer.setClearColor(0xffffff, 1)
      renderer.setRenderTarget(this.target)
      this.quad.render(renderer)
    } finally {
      RendererUtils.restoreRendererState(renderer, this.rendererState)
    }
  }

  dispose() {
    this.target.dispose()
    this.material.dispose()
  }
}

type AoProducerOptions = {
  useBentNormal?: boolean
  useContactShadows?: boolean
  frameHistory?: boolean
}

type AoStage = {
  setup: (builder: NodeBuilder) => unknown
  updateBefore: (frame: NodeFrame) => unknown
  dispose: () => void
}

type AoHistory = {
  broad: AoStage
  reuseBroad: UniformNode<'bool', boolean>
  /** AO-source view space to the previous broad draw's clip space. */
  broadClip: UniformNode<'mat4', Matrix4>
  /** View/projection the AO source depth was rendered with (reprojection target). */
  view: UniformNode<'mat4', Matrix4>
  proj: UniformNode<'mat4', Matrix4>
  /** 0 = unavailable, 1 = reprojected, 2 = same-frame depth (no inter-frame motion). */
  valid: UniformNode<'float', number>
  rejection?: Node<'float'>
}

type AoProducers = {
  stages: AoStage[]
  /** Screen-space AO (post-processing quads, AOVs). */
  visibility: Node<'float'>
  /** AO as scene materials read it (reprojected from the AO source frame in history mode). */
  materialVisibility: Node<'float'>
  bentNormalWorld: Node<'vec3'> | null
  sunContact: ReturnType<typeof createSunContactNode> | null
  history: AoHistory | null
}

function makeGtaoStages(
  depth: ReturnType<typeof texture>,
  normal: ReturnType<typeof sample> | null,
  camera: Camera,
  useBentNormal: boolean,
) {
  const makeStage = (radius: number, thickness: number, samples: number) => {
    const stage = useBentNormal
      ? new BentGTAONode(depth, normal!, camera)
      : gtao(depth, normal as never, camera)
    stage.radius.value = radius
    stage.thickness.value = thickness
    stage.samples.value = samples
    stage.resolutionScale = 0.5
    return stage
  }
  return { near: makeStage(0.24, 0.72, 9), broad: makeStage(1.15, 1.6, 6) }
}

/**
 * Ultra on frame history: the dual-radius GTAO + combine read the beauty pass's own depth before
 * this frame overwrites it (the previous frame's), with normals from the beauty `normal` MRT when
 * ink/AOV already writes one and reconstructed from depth otherwise. Materials reproject into
 * the AO source frame, so a moving camera samples matching surfaces; 0 extra scene draws.
 */
function createHistoryAoProducers(beauty: IndirectAOScenePass): AoProducers {
  const depth = texture(beauty.getTexture('depth'))
  const outputs = (beauty.getMRT() as { outputNodes?: Record<string, unknown> } | null)?.outputNodes
  const normalTexture =
    outputs?.normal && !beauty.reconstructAoNormals ? texture(beauty.getTexture('normal')) : null
  const normal = normalTexture
    ? sample((sampleUv) => unpackRGBToNormal(normalTexture.sample(sampleUv)))
    : null
  const { near, broad } = makeGtaoStages(depth, normal, beauty.camera, false)
  const history: AoHistory = {
    broad,
    reuseBroad: uniform(false),
    broadClip: uniform(new Matrix4()),
    view: uniform(new Matrix4()).setGroup(renderGroup),
    proj: uniform(new Matrix4()).setGroup(renderGroup),
    valid: uniform(0).setGroup(renderGroup),
  }
  const combined = new CombinedAOPass(
    near,
    broad,
    depth,
    beauty.camera,
    false,
    normal ?? undefined,
    history,
  )
  const sourcePos = history.view.mul(vec4(positionWorld, 1))
  const clip = history.proj.mul(sourcePos)
  const ndc = clip.xy.div(clip.w)
  const historyUv = vec2(ndc.x.mul(0.5).add(0.5), ndc.y.mul(-0.5).add(0.5))
  const onScreen = historyUv
    .greaterThanEqual(vec2(0))
    .all()
    .and(historyUv.lessThanEqual(vec2(1)).all())
    .and(clip.w.greaterThan(0))
    .and(history.valid.greaterThan(0.5))
  // Level 0 (no mips): no implicit derivatives inside the reprojection branch.
  const previous = texture(combined.target.texture, historyUv).level(int(0))
  const receiver = {
    uv: historyUv,
    position: sourcePos.xyz,
    normal: history.view.mul(vec4(normalTexture ? normalWorld : normalWorldGeometry, 0)).xyz,
  }
  const { depth: depthMatches, normal: normalMatches } = historyMatch(previous, receiver)
  // Velocity is the unjittered current-minus-previous NDC delta. Camera projection
  // includes the actual source jitter. Reject independently moving pixels beyond the
  // two jitter footprints instead of dragging a contact across another surface.
  const stable = outputs?.velocity
    ? screenUV
        .sub((velocity as unknown as Node<'vec2'>).mul(vec2(0.5, -0.5)))
        .sub(historyUv)
        .mul(screenSize)
        .abs()
        .lessThanEqual(vec2(2))
        .all()
        .or(history.valid.greaterThan(1.5))
    : history.valid.greaterThan(0.5)
  // Reuse the rejection predicates themselves for a diagnostic AOV. This graph is
  // compiled only if a diagnostic consumer requests it, without a GPU readback.
  history.rejection = select(
    history.valid.lessThan(0.5),
    float(1),
    select(
      onScreen,
      select(
        depthMatches,
        select(normalMatches, select(stable, float(0), float(5)), float(4)),
        float(3),
      ),
      float(2),
    ),
  )
  return {
    stages: [near, broad, combined],
    visibility: texture(combined.target.texture, screenUV).r,
    materialVisibility: readHistoryAo(previous, onScreen.and(stable), history.proj, receiver),
    bentNormalWorld: null,
    sunContact: null,
    history,
  }
}

function createAoProducers(
  beauty: IndirectAOScenePass,
  options: AoProducerOptions = {},
): AoProducers {
  const useBentNormal = options.useBentNormal === true
  const useContactShadows = options.useContactShadows === true
  if (options.frameHistory && !useBentNormal && !useContactShadows) {
    return createHistoryAoProducers(beauty)
  }
  const prePass = new HalfResolutionNormalPass(beauty)
  const depthTex = prePass.getTexture('depth')
  const depth = texture(depthTex)
  const packed = texture(prePass.getTexture('output'))
  const normal = sample((sampleUv) =>
    unpackRGBToNormal(useBentNormal ? packed.sample(sampleUv).rgb : packed.sample(sampleUv)),
  )
  const { near, broad } = makeGtaoStages(depth, normal, beauty.camera, useBentNormal)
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
  const visibility = useBentNormal ? combinedTexel.a : combinedTexel.r
  return {
    stages: [prePass, near, broad, combined],
    visibility,
    materialVisibility: visibility,
    bentNormalWorld: bentWorld,
    sunContact,
    history: null,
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
