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
import type { WebGPURenderer } from 'three/webgpu'
import { holdLiveFrame, isLiveFrameHeld } from '../lib/live-frame-hold'
import { timeSpan } from '../lib/perf-tracks'
import { renderWithSceneMatrices } from '../lib/scene-matrices'
import { requestShadowUpdate } from '../lib/shadow-cache'
import type { SnapshotCaptureResult } from '../lib/snapshot-pipeline'
import {
  registerViewportTelemetryCollector,
  type ViewportCameraPose,
  type ViewportTelemetryCollector,
} from '../lib/viewport-telemetry'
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
  private readonly telemetry: ViewportTelemetryCollector | undefined
  private unregisterTelemetry: (() => void) | null = null
  private readonly onError?: (cause: unknown) => void
  private readonly onDeviceLost?: (info: EngineDeviceLossInfo) => void
  private readonly createSnapshotPipelineFactory?: SnapshotPipelineFactory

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
    this.onDeviceLost = options.onDeviceLost
    this.telemetry = options.telemetry
    this.createSnapshotPipelineFactory = options.createSnapshotPipeline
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
   */
  setRenderPass(pass: EngineRenderPass | null): void {
    this.renderPass = pass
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
    if (this.disposed) return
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
    const intersections = this.raycaster.intersectObjects(
      [this.compiledRoot, this.islandRoot],
      true,
    )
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
    this.scheduler.dispose()
    this.stopTelemetryDelivery()
    this.perf.dispose()
    for (const phase of ENGINE_FRAME_PHASES) {
      this.phaseListeners[phase].clear()
    }
    this.renderPass = null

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
    const catchErrors = fromScheduler && !this.stepModeImperative
    const run = () => {
      const frameStartMs = this.now()
      this.telemetry?.frameStart()

      this.runPhase('pre', dt, engineTimeSeconds)
      this.runPhase('update', dt, engineTimeSeconds)
      this.runPhase('build', dt, engineTimeSeconds)
      this.runPhase('compile', dt, engineTimeSeconds)

      // Render phase: phase callbacks run first, followed by at most one GPU draw.
      this.runPhase('render', dt, engineTimeSeconds)
      this.drawScene()

      this.perf.recordFrame(dt, Math.max(0, this.now() - frameStartMs), this.scene)
      this.runPhase('post', dt, engineTimeSeconds)

      this.telemetry?.frameEnd(wallTimeMs, this.activeCamera as unknown as ViewportCameraPose)
    }

    if (!catchErrors) {
      timeSpan('frame-cpu', run)
      return
    }

    try {
      timeSpan('frame-cpu', run)
    } catch (error) {
      if (this.frameErrorReported) return
      this.frameErrorReported = true
      if (this.onError) this.onError(error)
      else console.error('[viewer-engine] a frame callback threw', error)
    }
  }

  private runPhase(phase: EngineFramePhase, dt: number, now: number): void {
    const listeners = this.phaseListeners[phase]
    if (listeners.size === 0) return
    for (const fn of [...listeners]) {
      fn(dt, now)
    }
  }

  private drawScene(): void {
    const renderer = this.managedRenderer?.renderer ?? null
    if (!renderer || this.deviceLost || this.scheduler.isDisableDraw || isLiveFrameHeld()) {
      this.perf.skipRender()
      return
    }
    this.perf.beforeRender(renderer)
    const encodeStart = this.now()
    timeSpan('render-encode', () =>
      renderWithSceneMatrices(this.scene, () => {
        if (this.renderPass) {
          this.renderPass(renderer, this.scene, this.activeCamera)
        } else {
          renderer.render(this.scene, this.activeCamera)
        }
      }),
    )
    this.perf.afterRender(renderer, Math.max(0, this.now() - encodeStart))
  }
}

/**
 * Creates a `ViewerEngine` and resolves once its GPU renderer is initialized.
 */
export async function createViewerEngine(options: ViewerEngineOptions): Promise<ViewerEngine> {
  const engine = new ViewerEngine(options)
  await engine.ready
  return engine
}
