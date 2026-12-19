import type { SceneDocument } from '@pascal-app/core/document'
import type { AnyNodeId } from '@pascal-app/core/schema'
import {
  type Camera,
  Group,
  Matrix3,
  type Object3D,
  type OrthographicCamera,
  PerspectiveCamera,
  Raycaster,
  Scene,
  Vector2,
  Vector3,
} from 'three'
import { TimestampQuery, type WebGPURenderer } from 'three/webgpu'
import { flushAfterViewerFrame } from '../lib/frame-demand'
import { beginFrameWork, endFrameWork } from '../lib/frame-work'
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
import { holdLiveFrame, isLiveFrameHeld } from '../lib/live-frame-hold'
import { observePerfFrameSubmission, refreshPerfPendingWork } from '../lib/perf-pending-work'
import { recordPerfSample, timeSpan } from '../lib/perf-tracks'
import { renderWithSceneMatrices } from '../lib/scene-matrices'
import {
  clearShadowPendingWork,
  requestShadowUpdate,
  suspendShadowPendingWork,
} from '../lib/shadow-cache'
import type { SnapshotCaptureResult } from '../lib/snapshot-pipeline'
import {
  registerViewportTelemetryCollector,
  type ViewportCameraPose,
  type ViewportTelemetryCollector,
} from '../lib/viewport-telemetry'
import { DocumentCompiler, type DocumentCompilerAdapter } from './compiler/document-compiler'
import { RenderCompiler } from './compiler/render-compiler'
import { DEFAULT_MAX_FPS, FrameScheduler, isDrawDisabledByQuery } from './frame-scheduler'
import { EnginePerfCollector } from './perf-counters'
import { acquireEngineRenderer, type ManagedRenderer } from './renderer-lifecycle'
import {
  ENGINE_FRAME_PHASES,
  type EngineBackend,
  type EngineDeviceLossInfo,
  type EngineFrameCallback,
  type EngineFrameDemandState,
  type EngineFramePhase,
  type EngineGpuDeviceLike,
  type EnginePerfCounters,
  type EngineRenderMode,
  type EngineRenderPass,
  type EngineWakeSource,
  type PickHit,
  type SnapshotCaptureOptions,
  type SnapshotPipelineFactory,
  type ViewerEngineContract,
  type ViewerEngineOptions,
} from './types'

export const DEFAULT_MAX_DPR = 1.5

function clampDpr(rawDpr: number, maxDpr: number): number {
  const safeMax = Number.isFinite(maxDpr) && maxDpr > 0 ? maxDpr : DEFAULT_MAX_DPR
  const safeRaw = Number.isFinite(rawDpr) && rawDpr > 0 ? rawDpr : 1
  const floor = Math.min(1, safeMax)
  return Math.min(Math.max(floor, safeRaw), safeMax)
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

  private maxDpr: number
  private requestedDpr: number
  private dpr: number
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
  private renderPass: EngineRenderPass | null = null
  private frameErrorReported = false
  private resourcesReleased = false
  private executingFrame = false
  private timestampResolveInFlight = false
  private timestampResolveAgain = false
  private timestampResolvePromise: Promise<void> | null = null
  private paused: boolean
  private externalLoop: boolean

  private readonly raycaster = new Raycaster()
  private readonly pointerNdc = new Vector2()
  private readonly normalMatrix = new Matrix3()
  private readonly worldNormal = new Vector3()

  constructor(options: ViewerEngineOptions) {
    this.canvas = options.canvas
    this.now = options.now ?? (() => performance.now())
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
    this.requestedDpr = options.dpr ?? readBrowserDpr()
    this.dpr = clampDpr(this.requestedDpr, this.maxDpr)
    this.size = resolveInitialSize(options.canvas, options.width, options.height)

    this.scene = options.scene ?? new Scene()
    this.compiledRoot = new Group()
    this.compiledRoot.name = 'compiled-root'
    this.compiler = new RenderCompiler(this.compiledRoot)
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

  compileDocument(document: SceneDocument, adapter: DocumentCompilerAdapter): () => void {
    this.compilerStop?.()
    // Between frames, compilation continues on tasks only while the engine runs: a paused engine
    // (hidden, or driven by its host) compiles on the frames and flushes it is given.
    const compiler = new DocumentCompiler(this.compiler, document, {
      ...adapter,
      continueOnTasks: () =>
        !this.paused &&
        !this.disposed &&
        !this.externalLoop &&
        !this.deviceLost &&
        globalThis.document?.visibilityState !== 'hidden',
    })
    this.documentCompiler = compiler
    const stops = [
      this.onFrame('compile', () => compiler.flush()),
      document.subscribe(() => this.requestFrame('compiler')),
      document.transient.subscribe(() => this.requestFrame('compiler-preview')),
    ]
    let detached = false
    const detach = () => {
      if (detached) return
      detached = true
      for (const stop of stops) stop()
      compiler.dispose()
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

  get pixelRatio(): number {
    return this.dpr
  }

  get viewportSize(): Readonly<{ width: number; height: number }> {
    return this.size
  }

  resize(width: number, height: number, dpr?: number): void {
    if (this.disposed) return
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return

    if (dpr !== undefined) this.requestedDpr = dpr
    this.dpr = clampDpr(this.requestedDpr, this.maxDpr)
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
    this.dpr = clampDpr(this.requestedDpr, this.maxDpr)
    this.applyRendererSize()
    this.requestFrame('resize')
  }

  setMaxDpr(maxDpr: number): void {
    if (this.disposed || !Number.isFinite(maxDpr) || maxDpr <= 0) return
    this.maxDpr = maxDpr
    this.dpr = clampDpr(this.requestedDpr, this.maxDpr)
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
   *
   * Hosting constraint: `drawScene()` already wraps this pass in
   * `renderWithSceneMatrices` and records GPU/queue timings; a hosted pass must
   * not nest another `renderWithSceneMatrices` call or duplicate GPU timing.
   */
  setRenderPass(pass: EngineRenderPass | null): void {
    this.renderPass = pass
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

  invalidateShadows(): void {
    if (this.disposed) return
    requestShadowUpdate()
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
    ].sort((a, b) => a.distance - b.distance)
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

    const releaseLiveHold = opts.holdLive === false ? null : holdLiveFrame()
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
    clearShadowPendingWork()
    if (this.managedRenderer) disposeGpuFrameTiming(this.managedRenderer.renderer)
    this.scheduler.dispose()
    this.compilerStop?.()
    this.compilerStop = null
    this.documentCompiler = null
    this.compiler.clear()
    this.stopTelemetryDelivery()
    this.perf.dispose()
    for (const phase of ENGINE_FRAME_PHASES) {
      this.phaseListeners[phase].clear()
    }
    this.renderPass = null
    this.timestampResolveInFlight = false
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
    this.readyResolved = true
    this.applyRendererSize()
    this.syncTelemetryDelivery()
    this.scheduler.start()
  }

  private applyRendererSize(): void {
    const renderer = this.managedRenderer?.renderer
    if (!renderer) return
    renderer.setPixelRatio?.(this.dpr)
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

  private runImperativeStep(nowMs: number | undefined): void {
    const prev = this.stepModeImperative
    this.stepModeImperative = true
    try {
      this.scheduler.step(nowMs)
    } finally {
      this.stepModeImperative = prev
    }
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
      beginFrameWork()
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
      this.drawScene(dt)
      if (this.disposed) return

      this.runPhase('post', dt, engineTimeSeconds)
      if (this.disposed) return
      flushAfterViewerFrame()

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

  private drawScene(dt: number): void {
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
    if (PERF_OVERLAY_ENABLED && this.shouldRecordGpuTiming(renderer))
      beginGpuTimingFrame(
        renderer as unknown as Parameters<typeof beginGpuTimingFrame>[0],
        encodeStart,
      )
    try {
      timeSpan('render-encode', () =>
        renderWithSceneMatrices(
          this.scene,
          (lights) => {
            // A custom pipeline may render several cameras; each renderer pass owns its frustum.
            if (this.renderPass) {
              this.renderPass(renderer, this.scene, this.activeCamera, dt)
            } else {
              this.compiler.renderCulled(this.activeCamera, lights, () =>
                renderer.render(this.scene, this.activeCamera),
              )
            }
          },
          renderer.shadowMap.enabled,
        ),
      )
      if (this.disposed) return
      this.perf.afterRender(renderer, Math.max(0, this.now() - encodeStart))
      if (PERF_OVERLAY_ENABLED)
        endGpuTimingFrame(
          renderer as unknown as Parameters<typeof endGpuTimingFrame>[0],
          this.now(),
        )
      if (PERF_OVERLAY_ENABLED || this.shouldRecordGpuTiming(renderer)) {
        this.recordFrameGpuTiming(renderer, encodeStart)
      }
    } finally {
      if (PERF_OVERLAY_ENABLED)
        endGpuTimingFrame(renderer as unknown as Parameters<typeof endGpuTimingFrame>[0])
      this.perf.cancelRender()
    }
  }

  private shouldRecordGpuTiming(renderer: WebGPURenderer): boolean {
    if (this.trackTimestampOption === false) return false
    if (this.trackTimestampOption === true || PERF_OVERLAY_ENABLED) return true
    return (
      (renderer as unknown as { backend?: { trackTimestamp?: boolean } }).backend
        ?.trackTimestamp === true
    )
  }

  private publishPerfSample(track: string, ms: number): void {
    if (PERF_OVERLAY_ENABLED) {
      // `recordPerfSample` fans out to `subscribePerfSamples`, feeding `this.perf` once.
      recordPerfSample(track, ms)
    } else {
      this.perf.recordSample(track, ms)
    }
  }

  private recordFrameGpuTiming(renderer: WebGPURenderer, submittedAt: number): void {
    const rendererLike = renderer as unknown as {
      backend?: {
        trackTimestamp?: boolean
        device?: EngineGpuDeviceLike
      }
      resolveTimestampsAsync?: (type: string) => Promise<number | undefined>
    }
    const device = rendererLike.backend?.device ?? this.managedRenderer?.device ?? null
    const queue = device?.queue
    if (queue && typeof queue.onSubmittedWorkDone === 'function') {
      const completed = queue.onSubmittedWorkDone()
      observePerfFrameSubmission(this.now(), completed)
      completed
        .then(() => {
          if (this.disposed) return
          this.publishPerfSample('gpu-queue', Math.max(0, this.now() - submittedAt))
        })
        .catch(() => {
          // Device lost or destroyed mid-flight — nothing to report.
        })
    } else if (PERF_OVERLAY_ENABLED) observePerfFrameSubmission(this.now(), undefined)
    if (PERF_OVERLAY_ENABLED)
      setGpuFrameFlush(renderer, async () => {
        await this.timestampResolvePromise
        // One follow-up covers queries queued before this flush, even if new draws keep arriving.
        await this.timestampResolvePromise
      })
    this.resolveFrameGpuTiming(renderer)
  }

  private resolveFrameGpuTiming(renderer: WebGPURenderer): void {
    const rendererLike = renderer as unknown as {
      backend?: { trackTimestamp?: boolean }
      resolveTimestampsAsync?: (type: string) => Promise<number | undefined>
    }
    // Off unless the backend enabled timestamp queries (device advertised 'timestamp-query').
    if (rendererLike.backend?.trackTimestamp !== true) return
    installGpuPassTiming(renderer as unknown as Parameters<typeof installGpuPassTiming>[0])
    if (this.timestampResolveInFlight) {
      this.timestampResolveAgain = true
      return
    }
    const pendingResolve = rendererLike.resolveTimestampsAsync?.(TimestampQuery.RENDER)
    if (!pendingResolve) return
    this.timestampResolveInFlight = true
    this.timestampResolvePromise = pendingResolve
      .then((ms) => {
        if (this.disposed) return
        const valid = typeof ms === 'number' && Number.isFinite(ms) && ms > 0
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
}

/**
 * Creates a `ViewerEngine` and resolves once its GPU renderer is initialized.
 */
export async function createViewerEngine(options: ViewerEngineOptions): Promise<ViewerEngine> {
  const engine = new ViewerEngine(options)
  try {
    await engine.ready
    return engine
  } catch (error) {
    await engine.dispose()
    throw error
  }
}
