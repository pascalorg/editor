import { type Light, type Material, Matrix4, type Mesh, type Scene, type ToneMapping } from 'three'
import GTAONode from 'three/addons/tsl/display/GTAONode.js'
import { diffuseColor, Fn, property, uniform, vec3, vec4 } from 'three/tsl'
import {
  type ContextNode,
  Lighting,
  LightsNode,
  type Node,
  type NodeBuilder,
  type NodeFrame,
  PassNode,
  Vector2,
  type WebGPURenderer,
} from 'three/webgpu'
import { type DrawObserver, observeRetainedDraws } from '../../engine/static-render-retained-draw'
import { type BeautyRenderHook, setActiveBeautyRenderHook } from '../beauty-pass-hook'
import { importedUnlitMaterial } from '../gltf-unlit'
import {
  type CameraLike,
  cameraKey,
  combineKeys,
  DrawSignature,
  historyState,
  isCameraCut,
  recordAOEvent,
} from './frame-history'
import {
  type BeautyLightingProfile,
  type BeautyLiveRenderState,
  type BeautyScenePass,
  hasVisibleRoomShadowSpots,
} from './room-shadow-lighting'
import { daylightRooms } from './rooms'

function transmitsLight(material: NodeBuilder['material']) {
  const glass = material as typeof material & { transmission?: number; transmissionNode?: Node }
  return material.transparent || (glass.transmission ?? 0) > 0 || !!glass.transmissionNode
}

// The imported-unlit marker is per material and is absent from Three's shader cache key.
const receiverWeight = uniform(1).onObjectUpdate(({ material }) =>
  importedUnlitMaterial(material) ? 0 : 1,
)

const indirectDiffuse = property('vec3', 'contactIndirectDiffuse')

/** Fraction of blocked indirect diffuse returned by the sky, in linear RGB. */
export const CONTACT_SKY_BOUNCE = vec3(0, 0.014, 0.084)

/** Carries the indirect diffuse term through the beauty MRT to the later contact pass. */
class CaptureLights extends LightsNode {
  override setup(builder: NodeBuilder) {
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
  pass.lighting ??= new CaptureLighting()
  return vec4(indirectDiffuse.mul(receiverWeight), diffuseColor.a)
}

/** The beauty pass of a viewport. It knows when its camera and its draws are idle. */
export class IndirectAOScenePass extends PassNode implements BeautyScenePass {
  private exteriorLighting: Lighting | null = null
  private indoorLighting: Lighting | null = null
  private dualLightingEnabled = false
  private liveFrameRendered = false
  private liveCallDepth = 1
  private liveToneMapping: ToneMapping | null = null
  private liveOutputColorSpace: string | null = null
  private onFirstLiveFrame: (() => void) | null = null
  private disposed = false
  /** Draws/frames tracked so the contact pass can skip idle frames. */
  private trackDraws = false
  private readonly drawSignature = new DrawSignature()
  private trackNormals = false
  private lastDrawSignature = Number.NaN
  /** Camera + draws + size of the last beauty render (the depth the contact pass reads). */
  private renderedKey = Number.NaN
  private hasRendered = false
  private readonly renderedWorld = new Matrix4()
  private beautyRenderer: { renderObject: RenderObjectFn } | null = null
  private readonly beautyHook: BeautyRenderHook<RenderObjectFn> = {
    hook: null,
    scene: this.scene,
    camera: this.camera,
    target: this.renderTarget,
    previous: null,
  }
  // A recorded draw calls renderBeautyObject once, a replay never does. Hash static
  // candidates in projection order so a recorded draw and its replay hash the same.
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
  private historyOwner: unknown
  private depthRevision = 0
  private historyGeneration = 0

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
    let reason: string | undefined
    if (this.historyOwner !== frame.renderer) reason = this.historyOwner ? 'renderer' : 'initial'
    else if (resized) reason = 'resize'
    else if (this.hasRendered && isCameraCut(this.renderedWorld, this.camera.matrixWorld))
      reason = 'cut'
    else if (revision !== this.depthRevision) reason = state?.depthReason ?? 'content'
    // Compiler publications bump geometryRevision even when the changed asset
    // is off screen. Compare this draw before discarding valid viewport depth.
    // Unknown/deforming geometry and multiple pending reasons fail closed.
    const verifyDraws =
      reason === 'content' &&
      revision === this.depthRevision + 1 &&
      this.hasRendered &&
      Number.isFinite(this.lastDrawSignature)
    if (reason && !verifyDraws) {
      if (this.hasRendered) recordAOEvent(this.camera, 'invalidations', reason)
      this.hasRendered = false
      this.renderedKey = this.lastDrawSignature = Number.NaN
      this.historyGeneration++
    }
    this.depthRevision = revision
    this.historyOwner = frame.renderer
    return verifyDraws
  }

  /** Contact AO frames skipped because camera and draws were idle (diagnostics/tests). */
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
    this.indoorLighting = shared ? current : new (current.constructor as new () => Lighting)()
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
    const result = this.renderBeauty(frame)
    if (verifyDraws && this.lastDrawSignature !== previousDraws) {
      this.historyGeneration++
      recordAOEvent(this.camera, 'invalidations', 'content')
    }
    if (!this.liveFrameRendered) {
      this.liveFrameRendered = true
      const callback = this.onFirstLiveFrame
      this.onFirstLiveFrame = null
      callback?.()
    }
    return result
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
    // Only contact AO from depth alone can safely ignore non-depth-writing
    // overlays. A normal MRT can still see them.
    this.trackNormals = Boolean(mrt?.outputNodes?.normal)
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
    this.renderedWorld.copy(camera.matrixWorld)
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
      setActiveBeautyRenderHook(outer)
      scope.hook = scope.previous = null
    }
  }

  override dispose() {
    if (this.disposed) return
    this.disposed = true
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
    super.updateBefore(frame)
    this.lastKey = this.beauty.contentKey
    this.generation = this.beauty.generation
  }
}

const _drawingBufferSize = new Vector2()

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
