import type { SceneDocument } from '@pascal-app/core/document'
import type { AnyNodeId } from '@pascal-app/core/schema'
import {
  type Camera,
  Group,
  type Material,
  Matrix3,
  type Object3D,
  type OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  type Texture,
  TextureUtils,
  Vector2,
  Vector3,
} from 'three'
import { TimestampQuery, type WebGPURenderer } from 'three/webgpu'
import {
  invalidateDeviceVariants,
  type PassKey,
  prepareVariant,
  rendererResidency,
  type VariantReceipt,
  type VariantRepresentative,
} from '../lib/daylight/variant-registry'
import { flushAfterViewerFrame } from '../lib/frame-demand'
import { beginFrameWork, endFrameWork } from '../lib/frame-work'
import {
  type ComputeTimedRenderer,
  collectGpuComputeSamples,
  installGpuComputeTiming,
} from '../lib/gpu-compute-timing'
import {
  beginGpuTimingFrame,
  collectGpuFrameSamples,
  disposeGpuFrameTiming,
  endGpuTimingFrame,
  GPU_PASS_TRACKS,
  GPU_PASSES,
  installGpuPassTiming,
  readGpuFrameSpanMs,
  readGpuPassTimes,
  setGpuFrameFlush,
} from '../lib/gpu-pass-timing'
import { PERF_OVERLAY_ENABLED } from '../lib/gpu-perf'
import { releaseHeldShaderBuilds } from '../lib/held-shader-builds'
import { InitialPresentation } from '../lib/initial-presentation'
import { holdLiveFrame, isLiveFrameHeld } from '../lib/live-frame-hold'
import { FarPomController } from '../lib/pbr-pom-far'
import { observePerfFrameSubmission, refreshPerfPendingWork } from '../lib/perf-pending-work'
import { recordPerfSample, timeSpan } from '../lib/perf-tracks'
import { renderWithSceneMatrices } from '../lib/scene-matrices'
import {
  clearShadowPendingWork,
  requestShadowUpdate,
  suspendShadowPendingWork,
} from '../lib/shadow-cache'
import type { ShadowUrgency } from '../lib/shadow-urgency'
import type { SnapshotCaptureResult } from '../lib/snapshot-pipeline'
import { surfaceHitOrder } from '../lib/surface-depth'
import {
  registerViewportTelemetryCollector,
  type ViewportCameraPose,
  type ViewportTelemetryCollector,
} from '../lib/viewport-telemetry'
import { DocumentCompiler, type DocumentCompilerAdapter } from './compiler/document-compiler'
import { RenderCompiler } from './compiler/render-compiler'
import { DynamicResolutionController, isDrsDisabled } from './dynamic-resolution'
import { DEFAULT_MAX_FPS, FrameScheduler, isDrawDisabledByQuery } from './frame-scheduler'
import { FrameWorkBudget } from './frame-work-budget'
import { EnginePerfCollector } from './perf-counters'
import { RenderBundles } from './render-bundles'
import { installRenderArrayCache } from './render-bundles-array-cache'
import { emptyBundleDiagnostics } from './render-bundles-cache'
import { acquireEngineRenderer, type ManagedRenderer } from './renderer-lifecycle'
import { Residency } from './residency'
import type { RestWork } from './rest-loop'
import {
  bumpRenderImmutabilityEpoch,
  type ImmutabilityMode,
  RenderImmutabilityController,
} from './static-render-immutability'
import { StaticRenderScene } from './static-render-scene'
import type { ViewPose, ViewRequest } from './stream-contracts'
import {
  ENGINE_FRAME_PHASES,
  type EngineBackend,
  type EngineDeviceLossInfo,
  type EngineFrameCallback,
  type EngineFrameDemandState,
  type EngineFramePhase,
  type EnginePerfCounters,
  type EngineRenderMode,
  type EngineRenderPass,
  type EngineRenderResources,
  type EngineWakeSource,
  type PickHit,
  type RenderBundleStats,
  type SnapshotCaptureOptions,
  type SnapshotPipelineFactory,
  type StaticSceneGuard,
  type ViewerEngineContract,
  type ViewerEngineOptions,
} from './types'
import { resetViewMotion, updateViewMotion } from './view-motion'
import { immutabilityFrame, renderWithFrameHooks } from './viewer-frame-hooks'

export const DEFAULT_MAX_DPR = 1.5

type RenderResources = EngineRenderResources & { captureActive?: () => boolean }

type EngineOptions = ViewerEngineOptions & {
  dynamicResolution?: boolean
  /** Hosts with independent export sessions can supply their current capture state. */
  captureActive?: boolean | (() => boolean)
}

let nextGeneration = 0
const PREWARM_MS = 2
type PrewarmBudget = { count: number; bytes: number; ms: number }

function uploadBytes(texture: Texture): number {
  const images = Array.isArray(texture.image) ? texture.image : [texture.image]
  const mipBytes = texture.mipmaps?.reduce(
    (total, mip) => total + ((mip as { data?: ArrayBufferView }).data?.byteLength ?? 0),
    0,
  )
  if (mipBytes) return mipBytes
  let bytes = 0
  for (const image of images) {
    if (!image) continue
    bytes +=
      image.data?.byteLength ??
      TextureUtils.getByteLength(
        image.width || image.naturalWidth || 1,
        image.height || image.naturalHeight || 1,
        texture.format,
        texture.type,
      ) * (image.depth || 1)
  }
  return Math.ceil(bytes * (texture.generateMipmaps ? 4 / 3 : 1))
}

function readBrowserDpr(): number {
  if (typeof window === 'undefined') return 1
  const dpr = window.devicePixelRatio
  return typeof dpr === 'number' && Number.isFinite(dpr) && dpr > 0 ? dpr : 1
}

function resolveInitialSize(
  canvas: HTMLCanvasElement,
  width?: number,
  height?: number,
): { width: number; height: number } {
  const candidate = canvas as unknown as {
    clientWidth?: number
    clientHeight?: number
    width?: number
    height?: number
  }
  const w = width ?? (candidate.clientWidth || candidate.width || 0)
  const h = height ?? (candidate.clientHeight || candidate.height || 0)
  return {
    width: Number.isFinite(w) && w > 0 ? w : 0,
    height: Number.isFinite(h) && h > 0 ? h : 0,
  }
}

function updateCameraProjection(camera: Camera, width: number, height: number): void {
  if (width <= 0 || height <= 0) return
  const candidate = camera as Camera & {
    isPerspectiveCamera?: boolean
    isOrthographicCamera?: boolean
    manual?: boolean
    aspect?: number
    left?: number
    right?: number
    top?: number
    bottom?: number
    updateProjectionMatrix?: () => void
  }
  if (candidate.manual === true) return
  if (candidate.isPerspectiveCamera) {
    candidate.aspect = width / height
    candidate.updateProjectionMatrix?.()
  } else if (candidate.isOrthographicCamera) {
    const ortho = candidate as OrthographicCamera
    ortho.left = -width / 2
    ortho.right = width / 2
    ortho.top = height / 2
    ortho.bottom = -height / 2
    ortho.updateProjectionMatrix()
  }
}

function resolveHitNodeId(object: Object3D): AnyNodeId | null {
  for (let current: Object3D | null = object; current; current = current.parent) {
    const nodeId = current.userData?.nodeId
    if (typeof nodeId === 'string' && nodeId.length > 0) return nodeId as AnyNodeId
  }
  return null
}

/**
 * Plain TypeScript viewer engine owning the renderer lifecycle, scene graph roots,
 * camera, resize/DPR capping, phased frame loop, on-demand rest/wake scheduler,
 * cached shadow invalidation, performance counters, and snapshot capture.
 *
 * Imports no React and no editor code.
 */
export class ViewerEngine implements ViewerEngineContract {
  readonly canvas: HTMLCanvasElement
  readonly scene: Scene
  private readonly deviceGeneration = ++nextGeneration
  readonly residency = new Residency({ epoch: '', sequence: 0, generation: this.deviceGeneration })
  readonly workBudget: FrameWorkBudget
  private lastView?: ViewRequest
  private presented = false
  readonly initialPresentation = new InitialPresentation()
  private firstDrawHolds = 0
  private readonly captureViews: ViewRequest[] = []
  private readonly farPom = new FarPomController()

  get renderBundleStats(): RenderBundleStats {
    return (
      this.bundles?.stats ?? {
        groups: 0,
        bundledDraws: 0,
        replayedGroups: 0,
        skippedReason: 'unavailable',
      }
    )
  }

  get renderBundleDiagnostics() {
    return this.bundles?.diagnostics ?? emptyBundleDiagnostics()
  }

  get frameBudget() {
    return this.executingFrame && !this.deviceLost && !this.disposed ? this.workBudget : undefined
  }

  get viewRequest() {
    return this.captureViews.at(-1) ?? this.lastView
  }

  viewPose(camera = this.activeCamera): ViewPose {
    camera.updateWorldMatrix(true, false)
    const projection = camera as PerspectiveCamera | OrthographicCamera
    return {
      viewMatrix: camera.matrixWorldInverse.toArray(),
      projectionMatrix: camera.projectionMatrix.toArray(),
      projection: (camera as OrthographicCamera).isOrthographicCamera
        ? 'orthographic'
        : 'perspective',
      clipping: [projection.near, projection.far],
    }
  }

  private beginWorkFrame(wallTimeMs: number): void {
    const pose = this.viewPose()
    const previous = this.lastView
    const moving =
      !!previous &&
      (pose.viewMatrix.some((n, i) => n !== previous.viewMatrix[i]) ||
        pose.projectionMatrix.some((n, i) => n !== previous.projectionMatrix[i]))
    const interaction = this.scheduler.consumeInteraction()
    this.updateResolution(wallTimeMs, moving || interaction)
    const immediate =
      interaction || !!this.walkSessions || this.stepModeImperative || !!this.captureOrXR()
    this.lastFrameInteractive = immediate
    const canBeCold = !immediate && this.canBeCold
    const coldMs =
      canBeCold && (!moving || this.workBudget.hasDirtyHydration)
        ? this.workBudget.requestedColdFrameMs
        : 0
    this.lastView = {
      ...pose,
      moving,
      epoch: this.residency.epoch,
      viewport: { ...this.size, dpr: this.pixelRatio },
      pass: this.managedRenderer?.renderer.xr?.isPresenting ? 'xr' : 'beauty',
      capture: false,
      deadline: this.now() + Math.max(1000 / this.scheduler.effectiveMaxFps, coldMs),
    }
    this.workBudget.beginFrame(this.lastView, immediate).drain()
  }

  private renderResources?: RenderResources
  connectRenderResources(resources: RenderResources): () => void {
    this.renderResources = resources
    return () => {
      if (this.renderResources === resources) this.renderResources = undefined
    }
  }

  private compilerStop: (() => void) | null = null
  documentCompiler: DocumentCompiler | null = null
  readonly compiler: RenderCompiler
  readonly compiledRoot: Group
  readonly islandRoot: Group
  readonly ready: Promise<void>

  private activeCamera: Camera
  private managedRenderer: ManagedRenderer | null = null
  private currentBackend: EngineBackend | null = null
  private readyResolved = false
  private disposed = false
  private deviceLost = false
  private disposePromise: Promise<void> | null = null

  private readonly resolution = new DynamicResolutionController()
  private readonly drsDisabled: boolean
  private readonly captureActive: EngineOptions['captureActive']
  private captureDepth = 0
  private releaseResolutionHold?: () => void
  private maxDpr: number
  private requestedDpr: number
  private canvasDpr: number
  private size: { width: number; height: number }

  private readonly now: () => number
  private readonly scheduler: FrameScheduler
  private readonly perf = new EnginePerfCollector()
  private telemetry: ViewportTelemetryCollector | undefined
  private unregisterTelemetry: (() => void) | null = null
  private readonly onError?: (cause: unknown) => void
  private readonly onFrameError?: (cause: unknown) => void
  private readonly onDeviceLost?: (info: EngineDeviceLossInfo) => void
  private readonly createSnapshotPipelineFactory?: SnapshotPipelineFactory
  private readonly trackTimestampOption: boolean | undefined

  private readonly phaseListeners: Record<EngineFramePhase, Set<EngineFrameCallback>> = {
    pre: new Set(),
    update: new Set(),
    build: new Set(),
    compile: new Set(),
    render: new Set(),
    post: new Set(),
  }
  private restoreArrayCache?: () => void
  private bundles?: RenderBundles
  private staticScene?: StaticRenderScene
  private restBakeAsked = false
  private readonly immutability = new RenderImmutabilityController()
  private immutabilityMode: ImmutabilityMode = 'hybrid'
  private refreshedEpoch: object | null = null
  private renderPass: EngineRenderPass | null = null
  private scalesInternally?: () => boolean
  private frameErrorReported = false
  private resourcesReleased = false
  private executingFrame = false
  private timestampResolveInFlight = false
  private timestampResolveAgain = false
  private timestampResolvePromise: Promise<void> | null = null
  private computeTimestampResolveInFlight = false
  private computeTimestampResolveAgain = false
  private computeTimestampResolvePromise: Promise<void> | null = null
  private paused: boolean
  private externalLoop: boolean

  private variantsInFlight = 0
  private readonly pendingMapChecks = new Set<() => void>()
  private readonly textureUploads = new Map<
    Texture,
    { ready: Promise<void>; failures: number; finish(): void }
  >()

  private readonly raycaster = new Raycaster()
  private readonly pointerNdc = new Vector2()
  private readonly normalMatrix = new Matrix3()
  private readonly worldNormal = new Vector3()

  constructor(options: EngineOptions) {
    this.canvas = options.canvas
    this.now = options.now ?? (() => performance.now())
    this.workBudget = new FrameWorkBudget(this.now, () => this.requestFrame('frame-work'))
    this.onError = options.onError
    this.onFrameError = options.onFrameError ?? options.onError
    this.onDeviceLost = options.onDeviceLost
    this.telemetry = options.telemetry
    this.createSnapshotPipelineFactory = options.createSnapshotPipeline
    this.trackTimestampOption = options.trackTimestamp
    this.paused = options.paused ?? false
    this.externalLoop = options.externalLoop ?? false

    this.maxDpr =
      typeof options.maxDpr === 'number' && Number.isFinite(options.maxDpr) && options.maxDpr > 0
        ? options.maxDpr
        : DEFAULT_MAX_DPR
    this.drsDisabled = options.dynamicResolution === false || isDrsDisabled()
    this.captureActive = options.captureActive
    this.requestedDpr = options.dpr ?? readBrowserDpr()
    this.canvasDpr = this.resolution.setDisplay(this.requestedDpr, this.maxDpr, this.now())
    this.size = resolveInitialSize(options.canvas, options.width, options.height)

    this.scene = options.scene ?? new Scene()
    this.compiledRoot = new Group()
    this.compiledRoot.name = 'compiled-root'
    this.compiler = new RenderCompiler(this.compiledRoot, () =>
      releaseHeldShaderBuilds(this.managedRenderer?.renderer),
    )
    this.islandRoot = new Group()
    this.islandRoot.name = 'island-root'
    this.scene.add(this.compiledRoot, this.islandRoot)

    if (options.camera) {
      this.activeCamera = options.camera
    } else {
      const aspect =
        this.size.width > 0 && this.size.height > 0 ? this.size.width / this.size.height : 1
      const camera = new PerspectiveCamera(50, aspect, 0.3, 1000)
      camera.position.set(50, 50, 50)
      camera.lookAt(0, 0, 0)
      this.activeCamera = camera
    }
    if (this.size.width > 0 && this.size.height > 0) {
      updateCameraProjection(this.activeCamera, this.size.width, this.size.height)
    }

    const wakeSources: EngineWakeSource[] = []
    if (options.document) {
      const doc = options.document
      wakeSources.push(
        {
          reason: 'scene',
          subscribe: (listener) => doc.subscribe(() => listener()),
        },
        {
          reason: 'transient',
          subscribe: (listener) => doc.transient.subscribe(listener),
        },
      )
    }
    if (options.wakeSources) {
      wakeSources.push(...options.wakeSources)
    }

    const disableDraw = options.disableDraw ?? isDrawDisabledByQuery()
    const inputTarget =
      options.inputTarget === undefined
        ? (options.canvas as unknown as EventTarget)
        : options.inputTarget

    this.scheduler = new FrameScheduler({
      mode: options.renderMode ?? 'continuous',
      maxFps: options.maxFps ?? DEFAULT_MAX_FPS,
      disableDraw,
      paused: this.paused,
      externalLoop: this.externalLoop,
      settleMs: options.settleMs,
      stallMs: options.stallMs,
      restPollMs: options.restPollMs,
      pendingWork: options.pendingWork,
      wakeSources,
      bridgeGlobalDemand: options.bridgeGlobalDemand ?? true,
      publishGlobalDiagnostics: options.publishGlobalDiagnostics ?? false,
      inputTarget,
      now: this.now,
      onBreakFrameRun: () => this.telemetry?.breakFrameRun(),
      onTick: (dt, engineTimeSeconds, wallTimeMs) =>
        this.executeFrame(dt, engineTimeSeconds, wallTimeMs, true),
    })

    if (options.controls) {
      this.scheduler.attachCameraControls(options.controls)
    }

    this.telemetry?.setFrameCap(this.scheduler.effectiveMaxFps)
    this.ready = this.initialize(options)
  }

  /**
   * An opaque loading screen covers the canvas until the scene is whole, and its host holds the
   * live frame. That is no capture: with no picture to keep smooth, builds and uploads may take
   * the longer frames of a load from the start.
   */
  holdFirstDraw(): () => void {
    this.firstDrawHolds++
    let held = true
    return () => {
      if (held) this.firstDrawHolds--
      held = false
    }
  }

  /** The picture stands still for a capture, and not for a loading screen. */
  private get heldByCapture() {
    return isLiveFrameHeld() && !this.firstDrawHolds
  }

  /** Before the first picture a frame must come soon, unless nobody can see it. */
  private get canBeCold() {
    return this.presented || this.firstDrawHolds > 0
  }

  compileDocument(document: SceneDocument, adapter: DocumentCompilerAdapter): () => void {
    this.compilerStop?.()
    const generation = ++nextGeneration
    const updateEpoch = () => this.residency.setEpoch({ ...document.revision(), generation })
    updateEpoch()
    // Subscribed before the compiler, which queues again on the new epoch what a packet leaves valid.
    const stopEpoch = document.subscribe(() => {
      updateEpoch()
      this.requestFrame('compiler')
    })
    const compiler = new DocumentCompiler(this.compiler, document, {
      ...adapter,
      frameBudget: () => this.frameBudget,
      enqueueResult: (signal, run) => {
        if (this.disposed || this.deviceLost) run()
        else this.workBudget.enqueue(this.residency.epoch, 1, 0, 0, signal, run)
      },
      wake: () => {
        adapter.wake?.()
        this.requestFrame('compiler')
      },
      continueOnTasks: () =>
        !this.paused &&
        !this.disposed &&
        !this.externalLoop &&
        !this.deviceLost &&
        globalThis.document?.visibilityState !== 'hidden',
    })
    this.documentCompiler = compiler
    const stops = [
      this.onFrame('compile', () => {
        if (compiler.pendingCount) void compiler.flush().catch((error) => this.onError?.(error))
      }),
      stopEpoch,
      document.transient.subscribe(() => this.requestFrame('compiler-preview')),
    ]
    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      for (const stop of stops) stop()
      compiler.dispose()
      this.residency.setEpoch({ epoch: '', sequence: 0, generation: ++nextGeneration })
      if (this.documentCompiler === compiler) this.documentCompiler = null
      if (this.compilerStop === detach) this.compilerStop = null
    }
    this.compilerStop = detach
    this.requestFrame('compiler')
    return detach
  }

  get renderer(): WebGPURenderer {
    if (this.disposed) {
      throw new Error('ViewerEngine has been disposed.')
    }
    if (!this.managedRenderer) {
      throw new Error('ViewerEngine renderer is not ready; await engine.ready first.')
    }
    return this.managedRenderer.renderer
  }

  get camera(): Camera {
    return this.activeCamera
  }

  get backend(): EngineBackend | null {
    return this.currentBackend
  }

  get isReady(): boolean {
    return this.readyResolved && !this.disposed
  }

  get isDisposed(): boolean {
    return this.disposed
  }

  get isDeviceLost(): boolean {
    return this.deviceLost
  }

  get dynamicResolution() {
    return this.resolution.telemetry
  }

  private captureOrXR() {
    return (
      this.captureDepth > 0 ||
      this.heldByCapture ||
      this.renderResources?.captureActive?.() ||
      this.managedRenderer?.renderer.xr?.isPresenting ||
      (typeof this.captureActive === 'function' ? this.captureActive() : this.captureActive)
    )
  }

  private updateResolution(now: number, moving: boolean) {
    const bypass =
      this.drsDisabled ||
      this.scheduler.isDisableDraw ||
      (this.documentCompiler?.pendingBesideDrag ?? 0) > 0 ||
      this.captureOrXR()
    const dpr = this.resolution.beginFrame(now, moving, bypass)
    if (this.resolution.active) {
      // Even a host with a short settle window needs one last native-resolution frame.
      this.releaseResolutionHold ??= this.scheduler.holdFrames('dynamic-resolution')
    } else {
      this.releaseResolutionHold?.()
      this.releaseResolutionHold = undefined
    }
    // A retained pipeline can acquire or release its internal targets between
    // frames without a DRS step. Only the engine changes the canvas backing store.
    const canvasDpr = this.scalesInternally?.() ? this.resolution.displayPixelRatio : dpr
    if (this.canvasDpr === canvasDpr) return
    this.canvasDpr = canvasDpr
    this.managedRenderer?.renderer.setPixelRatio(canvasDpr)
  }

  get pixelRatio(): number {
    return this.resolution.pixelRatio
  }

  get viewportSize(): Readonly<{ width: number; height: number }> {
    return this.size
  }

  resize(width: number, height: number, dpr?: number): void {
    if (this.disposed) return
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return

    if (dpr !== undefined) this.requestedDpr = dpr
    this.size = { width, height }
    updateCameraProjection(this.activeCamera, width, height)
    this.applyRendererSize()
    this.telemetry?.breakFrameRun()
    this.requestFrame('resize')
  }

  /** The display's pixel ratio changed (another monitor, browser zoom) with the CSS size unchanged. */
  setPixelRatio(dpr: number): void {
    if (this.disposed || !Number.isFinite(dpr) || dpr <= 0 || dpr === this.requestedDpr) return
    this.requestedDpr = dpr
    this.applyRendererSize()
    this.requestFrame('resize')
  }

  setMaxDpr(maxDpr: number): void {
    if (this.disposed || !Number.isFinite(maxDpr) || maxDpr <= 0) return
    this.maxDpr = maxDpr
    this.applyRendererSize()
    this.requestFrame('resize')
  }

  setCamera(camera: Camera): void {
    if (this.disposed || this.activeCamera === camera) return
    this.activeCamera = camera
    if (this.size.width > 0 && this.size.height > 0) {
      updateCameraProjection(camera, this.size.width, this.size.height)
    }
    this.requestFrame('camera')
  }

  setRenderMode(mode: EngineRenderMode): void {
    if (this.disposed) return
    this.scheduler.setMode(mode)
  }

  /** `full` for a published viewer, `hybrid` where the host edits the scene. */
  setImmutabilityMode(mode: ImmutabilityMode): void {
    this.immutabilityMode = mode
  }

  setMaxFps(fps: number): void {
    if (this.disposed) return
    this.scheduler.setMaxFps(fps)
    this.telemetry?.setFrameCap(this.scheduler.effectiveMaxFps)
  }

  setPaused(paused: boolean): void {
    if (this.disposed || this.paused === paused) return
    this.paused = paused
    this.scheduler.setPaused(paused)
    this.syncTelemetryDelivery()
  }

  setExternalLoop(external: boolean): void {
    if (this.disposed || this.externalLoop === external) return
    this.externalLoop = external
    this.scheduler.setExternalLoop(external)
    this.syncTelemetryDelivery()
  }

  /**
   * Replaces the default `renderer.render(scene, camera)` call inside the
   * `'render'` phase (used when hosting a post-processing pipeline so there is
   * never a second render per frame). Pass `null` to restore direct rendering.
   * A pass that scales its own targets reports ownership before each draw so
   * the presentation canvas stays at the capped display DPR.
   *
   * Hosting constraint: `drawScene()` already wraps this pass in
   * `renderWithSceneMatrices` and records GPU/queue timings; a hosted pass must
   * not nest another `renderWithSceneMatrices` call or duplicate GPU timing.
   */
  setRenderPass(pass: EngineRenderPass | null, scalesInternally?: () => boolean): void {
    this.renderPass = pass
    this.scalesInternally = pass ? scalesInternally : undefined
  }

  /** Swaps the field-telemetry collector told about each delivered frame. */
  setTelemetry(telemetry: ViewportTelemetryCollector | undefined): void {
    if (this.disposed || this.telemetry === telemetry) return
    this.stopTelemetryDelivery()
    this.telemetry = telemetry
    this.telemetry?.setFrameCap(this.scheduler.effectiveMaxFps)
    this.syncTelemetryDelivery()
  }

  attachCameraControls(controls: unknown): () => void {
    return this.scheduler.attachCameraControls(controls)
  }

  requestFrame(reason = 'request'): void {
    this.scheduler.requestFrame(reason)
  }

  holdFrames(reason = 'hold'): () => void {
    return this.scheduler.holdFrames(reason)
  }

  onRest(work: RestWork): () => void {
    if (this.disposed) return () => {}
    return this.scheduler.onRest((delta) => {
      if (this.disposed || this.deviceLost) return false
      // A capture owns the renderer until it is done.
      return this.captureOrXR() ? true : work(delta)
    })
  }

  onFrame(phase: EngineFramePhase, fn: EngineFrameCallback): () => void {
    if (this.disposed) return () => {}
    const set = this.phaseListeners[phase]
    set.add(fn)
    return () => {
      set.delete(fn)
    }
  }

  step(nowMs?: number): void {
    if (this.disposed || this.executingFrame) return
    this.runImperativeStep(nowMs)
  }

  /** The pass owner supplies the real MRT, clipping and light scope. Never warm
   * an approximate scene under the production pass key. */
  prepareVariant(
    pass: PassKey,
    compile: VariantRepresentative['compile'],
    signal?: AbortSignal,
  ): Promise<VariantReceipt> {
    const renderer = this.renderer
    const owner = rendererResidency(renderer)
    const epoch = this.residency.epoch
    const lifetime = this.residency.signal
    const abort = signal ? AbortSignal.any([signal, lifetime]) : lifetime
    if (!owner || abort.aborted)
      return Promise.reject(new DOMException('Variant cancelled', 'AbortError'))
    return prepareVariant(
      this.deviceGeneration,
      pass,
      {
        renderer,
        compile: (pending) =>
          new Promise<void>((resolve, reject) => {
            let running = false
            const finish = () => {
              if (running) this.variantsInFlight--
              running = false
              pending.removeEventListener('abort', cancel)
            }
            const cancel = () => {
              finish()
              reject(new DOMException('Variant cancelled', 'AbortError'))
            }
            pending.addEventListener('abort', cancel, { once: true })
            const start = () => {
              if (this.variantsInFlight >= 2) {
                this.workBudget.enqueue(epoch, 1, 0, 0, pending, start)
                return
              }
              this.variantsInFlight++
              running = true
              try {
                void compile(pending).then(resolve, reject).finally(finish)
              } catch (error) {
                finish()
                reject(error)
              }
            }
            this.workBudget.enqueue(epoch, 1, 0, 0, pending, start)
          }),
      },
      abort,
    )
  }

  /** Resolves once this renderer has initialized the resolved maps for a finer visual tier. */
  prewarmMaterialTextures(materials: Iterable<Material>): Promise<void> | undefined {
    const renderer = this.managedRenderer?.renderer
    if (!renderer || this.deviceLost || this.disposed || !renderer.initTexture) return
    const resolved = [...new Set(materials)]
    const mapsPending = () =>
      resolved.some(
        (material) =>
          this.renderResources?.materialMapsSettled(material) === false ||
          material.userData.pendingTextures > 0,
      )
    if (!mapsPending()) return this.queueResolvedTextures(renderer, resolved)

    // The material loader can attach several resolved maps together on a later task.
    // Give that assignment two frames, then upload whichever images are available.
    this.requestFrame('texture-prewarm')
    return new Promise<void>((done) => {
      let frames = 0
      const check = () => {
        if (!this.disposed && !this.deviceLost && ++frames < 2 && mapsPending()) return
        this.pendingMapChecks.delete(check)
        done(
          this.disposed || this.deviceLost
            ? undefined
            : this.queueResolvedTextures(renderer, resolved),
        )
      }
      this.pendingMapChecks.add(check)
    })
  }

  private queueResolvedTextures(renderer: WebGPURenderer, materials: Material[]) {
    const textures = new Set<Texture>()
    for (const material of materials) {
      for (const value of Object.values(material)) {
        if (value?.isTexture) textures.add(value)
        else if (value?.isNode)
          value.traverse((node: { value?: Texture }) => {
            if (node.value?.isTexture) textures.add(node.value)
          })
      }
    }
    const waits: Promise<void>[] = []
    for (const texture of textures) {
      // Render targets and not-yet-loaded images are owned by their producer.
      if (
        texture.isRenderTargetTexture ||
        !texture.version ||
        (!texture.image && !texture.mipmaps?.length) ||
        (texture.image as { complete?: boolean } | null)?.complete === false ||
        this.textureResident(renderer, texture)
      )
        continue
      let upload = this.textureUploads.get(texture)
      if (!upload) {
        let resolve!: () => void
        const promise = new Promise<void>((done) => {
          resolve = done
        })
        const finish = () => {
          this.textureUploads.delete(texture)
          texture.removeEventListener('dispose', finish)
          resolve()
        }
        upload = { ready: promise, failures: 0, finish }
        this.textureUploads.set(texture, upload)
        texture.addEventListener('dispose', finish)
      }
      waits.push(upload.ready)
    }
    if (!waits.length) return
    this.requestFrame('texture-prewarm')
    return Promise.all(waits).then(() => {})
  }

  private textureResident(renderer: WebGPURenderer, texture: Texture): boolean {
    // r187 Textures.updateTexture uses this version check before initializing a binding.
    const cache = (
      renderer as unknown as {
        _textures?: {
          has(texture: Texture): boolean
          get(texture: Texture): {
            initialized?: boolean
            version?: number
            isDefaultTexture?: boolean
          }
        }
      }
    )._textures
    const state = cache?.has(texture) ? cache.get(texture) : undefined
    return (
      state?.initialized === true && !state.isDefaultTexture && state.version === texture.version
    )
  }

  private hasQueuedTextures(renderer = this.managedRenderer?.renderer ?? null) {
    if (!renderer?.initTexture) return false
    return Boolean(
      this.textureUploads.size || this.renderResources?.hasPendingTexturePrewarm(renderer),
    )
  }

  private drainPrewarm(renderer: WebGPURenderer, budget: PrewarmBudget, maxCount: number): void {
    if (!renderer.initTexture) return
    const start = this.now()
    const timeLeft = (this.workBudget.coldFrame ? 24 : PREWARM_MS) - budget.ms
    const upload = (texture: Texture) => {
      const bytes = uploadBytes(texture)
      this.workBudget.chargeBytes(bytes)
      budget.bytes += bytes
      budget.count++
      renderer.initTexture(texture)
    }
    const background = {
      _textures: (renderer as unknown as { _textures?: unknown })._textures,
      initTexture: upload,
    }
    while (
      budget.count < maxCount &&
      this.workBudget.remainingBytes > 0 &&
      this.now() - start < timeLeft &&
      this.hasQueuedTextures(renderer) &&
      this.workBudget.tryStart('textures')
    ) {
      const first = this.textureUploads.entries().next().value
      if (!first) {
        // The global producer queue reveals size at dispatch. Stop immediately after an
        // indivisible upload crosses the byte target, and share that cost with the post pass.
        if (!this.renderResources?.drainTexturePrewarmQueue(background, 1)) break
        continue
      }
      const [texture, job] = first
      if (this.workBudget.spentBytes && uploadBytes(texture) > this.workBudget.remainingBytes) break
      try {
        if (!this.textureResident(renderer, texture)) upload(texture)
        job.finish()
      } catch {
        // A transient upload error keeps the coarse representation through the next attempt.
        if (++job.failures >= 3) job.finish()
        break
      }
    }
    budget.ms += this.now() - start
  }

  invalidateShadows(urgency?: ShadowUrgency): void {
    if (this.disposed) return
    requestShadowUpdate(undefined, urgency)
    this.requestFrame('shadows')
  }

  pick(ndcX: number, ndcY: number): PickHit[] {
    if (this.disposed) return []
    this.scene.updateMatrixWorld()
    this.activeCamera.updateMatrixWorld()
    this.pointerNdc.set(ndcX, ndcY)
    this.raycaster.setFromCamera(this.pointerNdc, this.activeCamera)
    const intersections = [
      ...this.compiler.pick(this.raycaster),
      ...this.raycaster.intersectObject(this.islandRoot, true),
    ].sort(surfaceHitOrder)
    const hits: PickHit[] = []
    for (let i = 0; i < intersections.length; i++) {
      const hit = intersections[i]!
      let normal: [number, number, number] | undefined
      if (hit.face) {
        this.normalMatrix.getNormalMatrix(hit.object.matrixWorld)
        this.worldNormal.copy(hit.face.normal).applyMatrix3(this.normalMatrix).normalize()
        normal = [this.worldNormal.x, this.worldNormal.y, this.worldNormal.z]
      }
      const partId =
        typeof hit.object.userData?.partId === 'string'
          ? (hit.object.userData.partId as string)
          : undefined
      const slotId =
        typeof hit.object.userData?.slotId === 'string'
          ? (hit.object.userData.slotId as string)
          : undefined
      hits.push({
        nodeId: resolveHitNodeId(hit.object),
        subId: hit.object.userData.subId,
        ...(partId !== undefined ? { partId } : {}),
        ...(slotId !== undefined ? { slotId } : {}),
        point: [hit.point.x, hit.point.y, hit.point.z],
        ...(normal !== undefined ? { normal } : {}),
        distance: hit.distance,
        object: hit.object,
      })
    }
    return hits
  }

  getFrameDemandState(): EngineFrameDemandState {
    return this.scheduler.getDemandState()
  }

  getPerfCounters(): EnginePerfCounters {
    return this.perf.snapshot(
      this.managedRenderer?.renderer ?? null,
      this.scene,
      this.scheduler.getDemandState(),
    )
  }

  async captureSnapshot(opts: SnapshotCaptureOptions = {}): Promise<SnapshotCaptureResult> {
    await this.ready
    if (this.disposed) {
      throw new Error('Cannot capture a snapshot after ViewerEngine has been disposed.')
    }
    if (this.deviceLost) {
      throw new Error('Cannot capture a snapshot after WebGPU device loss.')
    }

    const restoreViewport = this.resolution.active
    this.captureDepth++
    try {
      // The factory can size its targets immediately, before it resolves the pipeline.
      this.updateResolution(this.now(), false)
      return await this.runCapture(opts)
    } finally {
      this.captureDepth--
      if (restoreViewport) this.requestFrame('capture-complete')
    }
  }

  private async runCapture(opts: SnapshotCaptureOptions): Promise<SnapshotCaptureResult> {
    const captureCamera = opts.camera ?? this.activeCamera
    let pipeline = opts.pipeline ?? null
    let ownsPipeline = false

    if (!pipeline) {
      const factory = opts.createPipeline ?? this.createSnapshotPipelineFactory
      if (!factory) {
        throw new Error(
          'No snapshot pipeline configured. Pass `createSnapshotPipeline` in ViewerEngine options or `pipeline` / `createPipeline` to `captureSnapshot()`.',
        )
      }
      pipeline = await factory({
        renderer: this.renderer,
        scene: this.scene,
        camera: captureCamera,
        atmosphere: opts.atmosphere ?? null,
        studioBackdrop: opts.studioBackdrop,
      })
      if (!pipeline) {
        throw new Error('Snapshot pipeline failed to initialize.')
      }
      ownsPipeline = true
    }

    const captureView: ViewRequest = {
      ...this.viewPose(captureCamera),
      epoch: this.residency.epoch,
      viewport: opts.standardSize
        ? { width: opts.standardSize.w, height: opts.standardSize.h, dpr: 1 }
        : { ...this.size, dpr: this.pixelRatio },
      pass: 'capture',
      capture: true,
      moving: false,
      deadline: this.now() + 1000 / this.scheduler.effectiveMaxFps,
    }
    const releaseLiveHold = opts.holdLive === false ? null : holdLiveFrame()
    this.captureViews.push(captureView)
    try {
      if (opts.environment) {
        pipeline.applyEnvironment({
          theme: opts.environment.theme,
          transparent: opts.environment.transparent ?? false,
          grade: opts.environment.grade ?? true,
          edges: opts.environment.edges ?? 'soft',
          camera: opts.environment.camera ?? captureCamera,
        })
      }
      return await pipeline.capture({
        captureMode: opts.captureMode,
        cropRegion: opts.cropRegion,
        standardSize: opts.standardSize,
        mime: opts.mime,
      })
    } finally {
      this.captureViews.splice(this.captureViews.indexOf(captureView), 1)
      releaseLiveHold?.()
      if (ownsPipeline) pipeline.dispose()
    }
  }

  dispose(): Promise<void> {
    if (this.disposePromise) return this.disposePromise
    this.disposed = true
    this.releaseInstalledResources()

    this.disposePromise = (async () => {
      try {
        await this.ready
      } catch {
        // Initialization failure is already reported through `ready` / `onError`.
      }
      const managed = this.managedRenderer
      this.managedRenderer = null
      this.readyResolved = false
      if (managed) {
        await managed.dispose()
      }
    })()

    return this.disposePromise
  }

  private releaseInstalledResources(): void {
    if (this.resourcesReleased) return
    this.resourcesReleased = true
    for (const check of this.pendingMapChecks) check()
    for (const upload of this.textureUploads.values()) upload.finish()
    clearShadowPendingWork()
    if (this.managedRenderer) {
      invalidateDeviceVariants(this.managedRenderer.renderer)
      disposeGpuFrameTiming(this.managedRenderer.renderer)
    }
    this.workBudget.dispose()
    this.residency.dispose()
    this.scheduler.dispose()
    this.compilerStop?.()
    this.compilerStop = null
    this.documentCompiler = null
    this.compiler.clear()
    this.stopTelemetryDelivery()
    this.perf.dispose()
    this.farPom.dispose()
    for (const phase of ENGINE_FRAME_PHASES) {
      this.phaseListeners[phase].clear()
    }
    this.restoreArrayCache?.()
    this.restoreArrayCache = undefined
    this.immutability.dispose()
    bumpRenderImmutabilityEpoch('engine')
    this.bundles = undefined
    this.staticScene?.dispose()
    this.staticScene = undefined
    this.initialPresentation.dispose()
    this.renderPass = null
    this.scalesInternally = undefined
    if (!this.renderResources) resetViewMotion()
    this.renderResources = undefined
    this.timestampResolveInFlight = false
    this.computeTimestampResolveInFlight = false
  }

  private async initialize(options: ViewerEngineOptions): Promise<void> {
    let managed: ManagedRenderer
    try {
      managed = await acquireEngineRenderer({
        canvas: options.canvas,
        backend: options.backend,
        alpha: options.alpha,
        antialias: options.antialias,
        shadows: options.shadows,
        toneMapping: options.toneMapping,
        toneMappingExposure: options.toneMappingExposure,
        trackTimestamp: options.trackTimestamp,
        powerPreference: options.powerPreference,
        webgpuTimeoutMs: options.webgpuTimeoutMs,
        createRenderer: options.createRenderer,
        gpu: options.gpu,
        probeCanvas: options.probeCanvas,
        onDeviceLost: (info) => {
          this.deviceLost = true
          if (this.managedRenderer) invalidateDeviceVariants(this.managedRenderer.renderer)
          this.workBudget.dispose()
          this.residency.dispose()
          for (const check of this.pendingMapChecks) check()
          for (const upload of this.textureUploads.values()) upload.finish()
          this.scheduler.setPaused(true)
          this.stopTelemetryDelivery()
          this.onDeviceLost?.(info)
        },
        onError: (cause) => this.onError?.(cause),
      })
    } catch (error) {
      if (!this.disposed) this.onError?.(error)
      this.releaseInstalledResources()
      throw error
    }

    if (this.disposed) {
      await managed.dispose()
      return
    }

    this.managedRenderer = managed
    this.currentBackend = managed.backend
    if (managed.backend === 'webgpu')
      this.restoreArrayCache = installRenderArrayCache(managed.renderer)
    // Capture the lifecycle guard before any custom pipeline can swap the renderer hook.
    this.immutability.attach(managed.renderer)
    this.bundles = RenderBundles.create(
      managed.renderer,
      managed.renderer.getRenderObjectFunction?.() ?? null,
    )
    this.staticScene = StaticRenderScene.create(options.staticScene)
    bumpRenderImmutabilityEpoch('engine')
    this.readyResolved = true
    this.applyRendererSize()
    this.syncTelemetryDelivery()
    this.scheduler.start()
  }

  private applyRendererSize(): void {
    this.canvasDpr = this.resolution.setDisplay(this.requestedDpr, this.maxDpr, this.now())
    const renderer = this.managedRenderer?.renderer
    if (!renderer) return
    renderer.setPixelRatio?.(this.canvasDpr)
    if (this.size.width > 0 && this.size.height > 0) {
      renderer.setSize?.(this.size.width, this.size.height, false)
    }
  }

  private syncTelemetryDelivery(): void {
    if (!this.telemetry) return
    const active =
      this.readyResolved &&
      !this.disposed &&
      !this.deviceLost &&
      !this.paused &&
      !this.externalLoop &&
      !this.scheduler.isDisableDraw
    if (active) {
      if (!this.unregisterTelemetry) {
        this.telemetry.setDelivering(true)
        this.unregisterTelemetry = registerViewportTelemetryCollector(this.telemetry)
      }
    } else {
      this.stopTelemetryDelivery()
    }
  }

  private stopTelemetryDelivery(): void {
    if (!this.unregisterTelemetry) return
    this.telemetry?.setDelivering(false)
    this.unregisterTelemetry()
    this.unregisterTelemetry = null
  }

  private stepModeImperative = false
  private walkSessions = 0
  private pendingWalkDraws = 0
  private lastFrameInteractive = false

  /** Allow triple buffering while bounding the backlog of stale camera poses.
   * Walk holds continuous frames, so the first tick after a fence draws the latest pose. */
  paceWalkFrames(): () => void {
    this.walkSessions++
    let active = true
    return () => {
      if (active) this.walkSessions--
      active = false
    }
  }

  private runImperativeStep(nowMs: number | undefined): void {
    const prev = this.stepModeImperative
    this.stepModeImperative = true
    try {
      this.scheduler.step(nowMs)
    } finally {
      this.stepModeImperative = prev
    }
  }

  private deferHydrationDraw(wallTimeMs: number, uploaded: number) {
    const budget = this.workBudget
    // Controls can change the camera during the island update, after beginWorkFrame.
    const pose = budget.hydrating && this.viewPose()
    const cameraMovedDuringFrame =
      !!pose &&
      !(budget.hasDirtyHydration && !this.lastFrameInteractive) &&
      (pose.viewMatrix.some((n, i) => n !== this.lastView!.viewMatrix[i]) ||
        pose.projectionMatrix.some((n, i) => n !== this.lastView!.projectionMatrix[i]))
    const immediate =
      !this.presented ||
      !!this.walkSessions ||
      !!this.captureOrXR() ||
      (budget.hasDirtyHydration && this.lastFrameInteractive) ||
      cameraMovedDuringFrame
    return budget.deferHydrationDraw(wallTimeMs, uploaded, immediate)
  }

  private executeFrame(
    dt: number,
    engineTimeSeconds: number,
    wallTimeMs: number,
    fromScheduler: boolean,
  ): void {
    if (this.disposed || this.executingFrame) return
    this.executingFrame = true
    const catchErrors = fromScheduler && !this.stepModeImperative
    const run = () => {
      beginFrameWork(this)
      const frameStartMs = this.now()
      const activeRenderer = this.managedRenderer?.renderer ?? null
      if (
        activeRenderer &&
        !this.deviceLost &&
        !this.scheduler.isDisableDraw &&
        !isLiveFrameHeld()
      ) {
        this.perf.prepareFrame(activeRenderer)
      }
      this.telemetry?.frameStart()

      this.beginWorkFrame(wallTimeMs)
      this.runPhase('pre', dt, engineTimeSeconds)
      if (this.disposed) return
      this.runPhase('update', dt, engineTimeSeconds)
      if (this.disposed) return
      this.runPhase('build', dt, engineTimeSeconds)
      if (this.disposed) return
      this.runPhase('compile', dt, engineTimeSeconds)
      if (this.disposed) return

      // Render phase: phase callbacks run first, followed by at most one GPU draw.
      this.runPhase('render', dt, engineTimeSeconds)
      if (this.disposed) return
      const prewarm = { count: 0, bytes: 0, ms: 0 }
      // CPU phases, including input and destination preparation, keep ticking.
      const backpressured =
        this.walkSessions > 0 &&
        this.pendingWalkDraws >= 2 &&
        fromScheduler &&
        !this.stepModeImperative &&
        !this.captureOrXR()
      const canUpload =
        !backpressured &&
        activeRenderer &&
        !this.deviceLost &&
        !this.scheduler.isDisableDraw &&
        !this.heldByCapture
      const cold = this.canBeCold && this.workBudget.coldFrame
      if (canUpload) this.drainPrewarm(activeRenderer, prewarm, cold ? 48 : 2)
      if (cold && prewarm.count && this.hasQueuedTextures(activeRenderer))
        this.workBudget.deferInitialPresentation()
      if (
        backpressured ||
        (canUpload &&
          !this.firstDrawHolds &&
          fromScheduler &&
          this.deferHydrationDraw(wallTimeMs, prewarm.bytes))
      )
        this.perf.skipRender()
      else this.drawScene(dt, wallTimeMs)
      if (this.disposed) return

      this.runPhase('post', dt, engineTimeSeconds)
      if (this.disposed) return
      flushAfterViewerFrame()
      if (canUpload && !this.disposed) {
        for (const check of this.pendingMapChecks) check()
        this.drainPrewarm(activeRenderer, prewarm, cold ? 64 : 4)
        if (this.pendingMapChecks.size || this.hasQueuedTextures(activeRenderer)) {
          // The last structural turn may have left no room for even one upload.
          if (cold && (this.workBudget.spentBytes || !this.workBudget.remainingMs))
            this.workBudget.allowColdBuild(false)
          this.requestFrame('texture-prewarm')
        }
      }

      this.perf.recordFrame(dt, Math.max(0, this.now() - frameStartMs), this.scene)
      this.telemetry?.frameEnd(wallTimeMs, this.activeCamera as unknown as ViewportCameraPose)
    }

    try {
      if (!catchErrors) {
        timeSpan('frame-cpu', run)
        return
      }

      try {
        timeSpan('frame-cpu', run)
      } catch (error) {
        if (this.frameErrorReported) return
        this.frameErrorReported = true
        if (this.onFrameError) this.onFrameError(error)
        else console.error('[viewer-engine] a frame callback threw', error)
      }
    } finally {
      endFrameWork()
      this.executingFrame = false
    }
  }

  private runPhase(phase: EngineFramePhase, dt: number, now: number): void {
    if (this.disposed) return
    const listeners = this.phaseListeners[phase]
    if (listeners.size === 0) return
    for (const fn of [...listeners]) {
      if (this.disposed) return
      fn(dt, now)
    }
  }

  /**
   * A document revision replaces resources the draws cannot see change. A compiled page does not:
   * it brings its own draws, and a draw refreshes in full the first time.
   */
  private trackRefreshEpoch(): void {
    const { epoch } = this.residency
    if (epoch === this.refreshedEpoch) return
    this.refreshedEpoch = epoch
    bumpRenderImmutabilityEpoch('engine')
  }

  /** The static scene bakes on its second idle draw, and at rest nothing else asks for one. */
  private wakeForRestBake({ hasDirtyNodes, liveLevelIds }: StaticSceneGuard): void {
    const scene = this.staticScene
    const waiting = !!scene && !scene.isReady && !hasDirtyNodes && !liveLevelIds?.size
    const idle = waiting && scene.getStats().lastFallbackReason === 'not-armed-idle'
    if (idle && !this.restBakeAsked) this.requestFrame('static-prebake')
    this.restBakeAsked = idle
  }

  private drawScene(dt: number, wallTimeMs: number): void {
    if (this.disposed) return
    const renderer = this.managedRenderer?.renderer ?? null
    if (!renderer || this.deviceLost || this.scheduler.isDisableDraw || isLiveFrameHeld()) {
      if (PERF_OVERLAY_ENABLED) suspendShadowPendingWork()
      this.perf.skipRender()
      return
    }
    this.perf.beforeRender(renderer)
    const encodeStart = this.now()
    if (PERF_OVERLAY_ENABLED) refreshPerfPendingWork()
    const timed = renderer as unknown as Parameters<typeof beginGpuTimingFrame>[0]
    if (PERF_OVERLAY_ENABLED && this.shouldRecordGpuTiming(renderer))
      beginGpuTimingFrame(timed, encodeStart)
    const bundles = this.bundles
    let submitted = false
    try {
      const resources = this.renderResources
      resources?.enforceHarvestedLightLayers()
      const bypass = Boolean(this.captureOrXR())
      const guard = resources?.readSceneGuard?.()
      const walkActive = this.walkSessions > 0
      const { immutabilityMode, initialPresentation } = this
      const { hasDirtyHydration } = this.workBudget
      const { storeys } = this.compiler
      this.trackRefreshEpoch()
      updateViewMotion(this.activeCamera)
      const useBaked =
        this.staticScene?.prepare(this.scene, {
          presented: this.presented,
          hasDirtyHydration: hasDirtyHydration || initialPresentation.loading,
          bypass,
          moving: Boolean(this.lastView?.moving),
          walkActive,
          shadowsEnabled: renderer.shadowMap.enabled,
          compilerGeneration: this.compiler.pageGeneration,
          guard,
        }) ?? false
      if (guard?.hasNodes) this.wakeForRestBake(guard)
      // Prewarm queues include hidden materials. RenderBundles checks each visible
      // material's maps and versions, then warms it through two native submissions.
      const bundlesBypassed = bypass || (useBaked && !this.staticScene?.keepBundles)
      bundles?.begin(renderer, this.scene, this.activeCamera, bundlesBypassed, resources)
      this.immutability.begin(
        renderer,
        immutabilityFrame(immutabilityMode, walkActive, bypass, bundlesBypassed, storeys, guard),
        this.activeCamera,
      )
      const hooked = {
        renderer,
        scene: this.scene,
        activeCamera: this.activeCamera,
        compiler: this.compiler,
        farPom: this.farPom,
        bundlesBypassed,
        customRenderPass: this.renderPass,
        resources,
        dt,
      }
      const ahead = useBaked || bypass ? null : this.staticScene?.ahead
      const renderPassWithScene = (lights: Parameters<typeof renderWithFrameHooks>[1]) =>
        ahead
          ? ahead.render(renderer, this.scene, () => renderWithFrameHooks(hooked, lights))
          : renderWithFrameHooks(hooked, lights)
      const draw = () =>
        useBaked
          ? this.staticScene!.render(this.scene, renderPassWithScene, renderer.shadowMap.enabled)
          : renderWithSceneMatrices(this.scene, renderPassWithScene, renderer.shadowMap.enabled)
      const lacked = !initialPresentation.complete
      timeSpan('render-encode', () =>
        bypass || this.stepModeImperative
          ? initialPresentation.drawWhole(draw, renderer)
          : initialPresentation.draw(draw, hasDirtyHydration, guard),
      )
      // Also after a whole draw: it can have been of another view.
      if (lacked || !initialPresentation.complete) this.requestFrame('deferred-program')
      if (this.disposed) return
      submitted = this.presented = true
      this.resolution.recordDraw(wallTimeMs)
      this.perf.afterRender(renderer, Math.max(0, this.now() - encodeStart))
      if (PERF_OVERLAY_ENABLED) endGpuTimingFrame(timed, this.now())
      if (this.detailedGpuTiming || this.walkSessions > 0)
        this.recordFrameSubmission(renderer, encodeStart)
      if (this.shouldRecordGpuTiming(renderer)) {
        this.resolveFrameGpuTiming(renderer)
        if (PERF_OVERLAY_ENABLED) this.resolveComputeGpuTiming(renderer)
      }
    } finally {
      this.immutability.end()
      bundles?.end(submitted)
      if (PERF_OVERLAY_ENABLED) endGpuTimingFrame(timed)
      this.perf.cancelRender()
    }
  }

  private get detailedGpuTiming() {
    return PERF_OVERLAY_ENABLED || this.trackTimestampOption === true
  }

  private shouldRecordGpuTiming(renderer: WebGPURenderer): boolean {
    if (this.trackTimestampOption === false) return false
    const { backend } = renderer as unknown as { backend?: { trackTimestamp?: boolean } }
    return backend?.trackTimestamp === true
  }

  private publishPerfSample(track: string, ms: number): void {
    if (PERF_OVERLAY_ENABLED) {
      // `recordPerfSample` fans out to `subscribePerfSamples`, feeding `this.perf` once.
      recordPerfSample(track, ms)
    } else {
      this.perf.recordSample(track, ms)
    }
  }

  private recordFrameSubmission(renderer: WebGPURenderer, submittedAt: number): void {
    const queue = this.managedRenderer?.device?.queue
    if (queue && typeof queue.onSubmittedWorkDone === 'function') {
      const completed = queue.onSubmittedWorkDone()
      const paced = this.walkSessions > 0
      if (paced) this.pendingWalkDraws++
      if (this.detailedGpuTiming) observePerfFrameSubmission(this.now(), completed)
      const release = () => {
        if (paced) this.pendingWalkDraws--
      }
      completed.then(() => {
        release()
        if (!this.disposed && this.detailedGpuTiming)
          this.publishPerfSample('gpu-queue', Math.max(0, this.now() - submittedAt))
      }, release)
    } else if (PERF_OVERLAY_ENABLED) observePerfFrameSubmission(this.now(), undefined)
    if (PERF_OVERLAY_ENABLED)
      setGpuFrameFlush(renderer, async () => {
        await Promise.all([this.timestampResolvePromise, this.computeTimestampResolvePromise])
        // One follow-up covers queries queued before this flush, even if new draws keep arriving.
        await Promise.all([this.timestampResolvePromise, this.computeTimestampResolvePromise])
      })
  }

  private resolveFrameGpuTiming(renderer: WebGPURenderer): void {
    // r187 returns the previous duration when there are no new render queries.
    const backend = renderer.backend as {
      timestampQueryPool?: { render?: { currentQueryIndex: number } }
    }
    if (backend.timestampQueryPool?.render?.currentQueryIndex === 0) return
    if (this.detailedGpuTiming)
      installGpuPassTiming(renderer as unknown as Parameters<typeof installGpuPassTiming>[0])
    if (this.timestampResolveInFlight) {
      this.timestampResolveAgain = true
      return
    }
    const pendingResolve = renderer.resolveTimestampsAsync?.(TimestampQuery.RENDER)
    if (!pendingResolve) return
    const epoch = this.resolution.sampleEpoch
    const drawnAt = this.resolution.sampleTime
    this.timestampResolveInFlight = true
    this.timestampResolvePromise = pendingResolve
      .then((ms) => {
        if (this.disposed) return
        const valid = typeof ms === 'number' && Number.isFinite(ms) && ms > 0
        // Automatic DRS needs only the latest GPU duration, without inspector
        // hooks, per-pass accounting or a queue fence.
        if (!this.detailedGpuTiming) {
          if (valid) {
            this.resolution.recordGpu(ms, epoch, drawnAt)
            this.perf.recordSample('gpu-render', ms)
          }
          return
        }
        const times =
          PERF_OVERLAY_ENABLED || valid
            ? readGpuPassTimes(renderer as unknown as Parameters<typeof readGpuPassTimes>[0])
            : null
        const spanMs = readGpuFrameSpanMs(
          renderer as unknown as Parameters<typeof readGpuFrameSpanMs>[0],
        )
        const frameMs = spanMs !== null && Number.isFinite(spanMs) && spanMs > 0 ? spanMs : ms
        if (PERF_OVERLAY_ENABLED)
          collectGpuFrameSamples(
            renderer as unknown as Parameters<typeof collectGpuFrameSamples>[0],
          )
        if (typeof frameMs === 'number' && Number.isFinite(frameMs) && frameMs > 0) {
          // A previous resolve's span may still be cached when there are no new pass times.
          if (times) this.resolution.recordGpu(frameMs, epoch, drawnAt)
          else if (valid) this.resolution.recordGpu(ms, epoch, drawnAt)
          this.publishPerfSample('gpu-render', frameMs)
          if (times) {
            for (const pass of GPU_PASSES) {
              this.publishPerfSample(GPU_PASS_TRACKS[pass], times[pass])
            }
          }
        }
      })
      .catch(() => {
        // Query pool disposed mid-flight — nothing to report.
      })
      .finally(() => {
        this.timestampResolveInFlight = false
        this.timestampResolvePromise = null
        if (this.timestampResolveAgain && !this.disposed) {
          this.timestampResolveAgain = false
          this.resolveFrameGpuTiming(renderer)
        }
      })
  }

  private resolveComputeGpuTiming(renderer: WebGPURenderer): void {
    const backend = renderer.backend as {
      timestampQueryPool?: { compute?: { currentQueryIndex: number } }
    }
    if (!backend.timestampQueryPool?.compute?.currentQueryIndex) return
    installGpuComputeTiming(renderer as unknown as ComputeTimedRenderer)
    if (this.computeTimestampResolveInFlight) {
      this.computeTimestampResolveAgain = true
      return
    }
    const pendingResolve = renderer.resolveTimestampsAsync?.(TimestampQuery.COMPUTE)
    if (!pendingResolve) return
    this.computeTimestampResolveInFlight = true
    this.computeTimestampResolvePromise = pendingResolve
      .then(() => {
        if (this.disposed) return
        collectGpuComputeSamples(renderer as unknown as ComputeTimedRenderer)
      })
      .catch(() => {
        // Compute query pool disposed mid-flight — nothing to report.
      })
      .finally(() => {
        this.computeTimestampResolveInFlight = false
        this.computeTimestampResolvePromise = null
        if (this.computeTimestampResolveAgain && !this.disposed) {
          this.computeTimestampResolveAgain = false
          this.resolveComputeGpuTiming(renderer)
        }
      })
  }
}

/**
 * Creates a `ViewerEngine` and resolves once its GPU renderer is initialized.
 */
export async function createViewerEngine(options: EngineOptions): Promise<ViewerEngine> {
  const engine = new ViewerEngine(options)
  try {
    await engine.ready
    return engine
  } catch (error) {
    await engine.dispose()
    throw error
  }
}
