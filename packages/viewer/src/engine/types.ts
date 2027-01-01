import type { SceneDocument } from '@pascal-app/core/document'
import type { AnyNodeId } from '@pascal-app/core/schema'
import type { Camera, Group, Material, Object3D, Scene, ToneMapping } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import type { SceneAtmosphereSource } from '../components/viewer/scene-atmosphere'
import type { EdgeMode } from '../lib/edge-style'
import type {
  RendererBackendParameters,
  RendererCapabilityCanvas,
  RendererPowerPreference,
} from '../lib/renderer-capability'
import type { SceneTheme } from '../lib/scene-themes'
import type { ShadowUrgency } from '../lib/shadow-urgency'
import type {
  SnapshotCaptureMode,
  SnapshotCaptureResult,
  SnapshotCropRegion,
  SnapshotPipeline,
  SnapshotSize,
  StudioBackdrop,
} from '../lib/snapshot-pipeline'
import type { ViewportTelemetryCollector } from '../lib/viewport-telemetry'
import type { RestWork } from './rest-loop'

export const ENGINE_FRAME_PHASES = ['pre', 'update', 'build', 'compile', 'render', 'post'] as const

export type EngineFramePhase = (typeof ENGINE_FRAME_PHASES)[number]

export type EngineFrameCallback = (dt: number, now: number) => void

export type EngineRenderMode = 'continuous' | 'on-demand'

export type EngineBackendPreference = 'auto' | 'webgpu' | 'webgl'

export type EngineBackend = 'webgpu' | 'webgl'

/** Structural mirror of `GPUDeviceLostInfo` without requiring WebGPU DOM ambient types. */
export type EngineDeviceLossInfo = {
  reason?: string
  message?: string
}

/** Structural mirror of `GPUDevice` used for lifecycle monitoring and explicit disposal. */
export type EngineGpuDeviceLike = {
  lost?: Promise<EngineDeviceLossInfo>
  destroy?: () => void
  label?: string
  features?: Iterable<string>
  adapterInfo?: {
    vendor?: string
    architecture?: string
    description?: string
    device?: string
    isFallbackAdapter?: boolean
  }
  addEventListener?: (type: string, listener: (event: unknown) => void) => void
  removeEventListener?: (type: string, listener: (event: unknown) => void) => void
  queue?: {
    onSubmittedWorkDone?: () => Promise<void>
  }
}

export type EngineGpuAdapterLike = {
  features?: Iterable<string>
  requestDevice(descriptor?: { requiredFeatures?: string[] }): Promise<unknown>
}

export type EngineGpuLike = {
  requestAdapter(options?: Record<string, unknown>): Promise<EngineGpuAdapterLike | null>
}

export type EngineRendererCreateParams = RendererBackendParameters & {
  canvas: HTMLCanvasElement
  alpha: boolean
  antialias: boolean
  reversedDepthBuffer?: boolean
  trackTimestamp: boolean
}

export type EngineRendererFactory = (params: EngineRendererCreateParams) => WebGPURenderer

/** The frame's one draw; `dt` is the frame's delta in seconds. */
export type EngineRenderPass = (
  renderer: WebGPURenderer,
  scene: Scene,
  camera: Camera,
  dt: number,
) => void

export type EngineWakeSource = {
  reason: string
  subscribe: (listener: () => void) => () => void
}

export type SnapshotPipelineParams = {
  renderer: WebGPURenderer
  scene: Scene
  camera: Camera
  atmosphere?: SceneAtmosphereSource | null
  studioBackdrop?: StudioBackdrop
}

/** Compatible with `createSnapshotPipeline` and `createPlainSnapshotPipeline`. */
export type SnapshotPipelineFactory = (
  params: SnapshotPipelineParams,
) => Promise<SnapshotPipeline | null>

export type SnapshotEnvironmentOptions = {
  theme: SceneTheme
  transparent?: boolean
  grade?: boolean
  edges?: EdgeMode
  camera?: Camera
}

export type SnapshotCaptureOptions = {
  captureMode?: SnapshotCaptureMode
  cropRegion?: SnapshotCropRegion
  standardSize?: SnapshotSize
  mime?: string
  camera?: Camera
  atmosphere?: SceneAtmosphereSource | null
  studioBackdrop?: StudioBackdrop
  environment?: SnapshotEnvironmentOptions
  /** Reuse a caller-owned snapshot pipeline instead of creating a transient one. */
  pipeline?: SnapshotPipeline
  /** Override the pipeline factory used for this capture. */
  createPipeline?: SnapshotPipelineFactory
  /** Hold live viewport draws while capturing (defaults to true). */
  holdLive?: boolean
}

export type PickHit = {
  subId?: string
  nodeId: AnyNodeId | null
  partId?: string
  slotId?: string
  point: [number, number, number]
  normal?: [number, number, number]
  distance: number
  object: Object3D
}

export type EngineFrameDemandState = {
  mode: EngineRenderMode | null
  resting: boolean
  rests: number
  wakes: Record<string, number>
}

export type EnginePerfTrackLine = {
  name: string
  totalMs: number
  count: number
  maxMs: number
}

/**
 * Runtime performance counters compatible with `PerfMonitor` / `PerfStats`.
 */
export type EnginePerfCounters = {
  frames: number
  fps: number
  frameMs: number
  frameMaxMs: number
  encodeMs: number
  encodeMaxMs: number
  gpuMs: number
  gpuMaxMs: number
  gpuTracked: boolean
  queueMs: number
  queueMaxMs: number
  drawCalls: number
  triangles: number
  geometries: number
  textures: number
  gpuBytes: number
  heapBytes: number
  meshes: number
  lines: number
  sprites: number
  lights: number
  tracks: EnginePerfTrackLine[]
  frameDemand: EngineFrameDemandState
}

/** Optional island resources. The plain engine never loads scene stores. */
export type SceneOpenings = { ids: Iterable<string>; swinging: boolean }

export interface StaticSceneGuard {
  nodesRef: object
  geometryRevision: number
  hasDirtyNodes: boolean
  interactiveBypass: boolean
  sectionActive: boolean
  walkthroughMode: boolean
  /** Levels currently edited via live transforms, overrides, or dirty nodes (including linked copies). */
  liveLevelIds?: ReadonlySet<string>
  /** True when a live transform, override, or dirty node belongs outside any level. */
  hasGlobalLiveEdit?: boolean
  /** Levels hidden from color passes while still casting shadows (`hideLevelsAboveSelection` / `solo`). */
  shadowOnlyLevels?: { has(obj: Object3D): boolean }
  /** Whether the compiler draws a node: an edit of it brings its own pages, and no bake holds it. */
  compilerDraws?: (node: object) => boolean
  /** Live sceneRegistry mapping from level `Object3D` to Pascal `levelId`. */
  levelIdByObject?: ReadonlyMap<Object3D, string>
  /** Prototype `levelId` -> dependent linked `levelId`s so edits invalidate linked copies too. */
  linkedDependentsByProto?: ReadonlyMap<string, readonly string[]>
  /** False while the document has not loaded any root nodes yet (prevents premature empty-scene bake). */
  hasNodes?: boolean
  /** The doors and the windows, and whether one of them is on its way. */
  openings?: SceneOpenings
  /** Currently hovered/selected scene objects so batched furniture released by NodeBatchSystem stays visible. */
  interactiveObjects?: readonly Object3D[]
}

export interface EngineRenderResources {
  materialMapsSettled(material: Material): boolean
  hasPendingTexturePrewarm(renderer?: unknown): boolean
  drainTexturePrewarmQueue(renderer: unknown, maxCount: number): number
  enforceHarvestedLightLayers(): void
  cullDistantTransmissiveParticles(scene: Scene, camera: Camera): Object3D[]
  restoreCulledTransmissiveParticles(hidden: Object3D[]): void
  readSceneGuard?(): StaticSceneGuard
}

export type ViewerEngineOptions = {
  canvas: HTMLCanvasElement
  document?: Pick<SceneDocument, 'subscribe' | 'transient'>
  scene?: Scene
  camera?: Camera
  controls?: unknown
  backend?: EngineBackendPreference
  renderMode?: EngineRenderMode
  staticScene?: boolean
  maxFps?: number
  maxDpr?: number
  width?: number
  height?: number
  dpr?: number
  alpha?: boolean
  antialias?: boolean
  shadows?: boolean
  toneMapping?: ToneMapping
  toneMappingExposure?: number
  trackTimestamp?: boolean
  disableDraw?: boolean
  paused?: boolean
  externalLoop?: boolean
  powerPreference?: RendererPowerPreference
  webgpuTimeoutMs?: number
  settleMs?: number
  stallMs?: number
  restPollMs?: number
  pendingWork?: () => number
  wakeSources?: readonly EngineWakeSource[]
  /** Subscribe to global `requestViewerFrame` / `holdViewerFrames` helpers (defaults to true). */
  bridgeGlobalDemand?: boolean
  /** Mirror frame-demand mode/rest/wake diagnostics into the module-level probe (defaults to false). */
  publishGlobalDiagnostics?: boolean
  /** DOM element receiving pointer wake events (defaults to `canvas`). */
  inputTarget?: EventTarget | null
  telemetry?: ViewportTelemetryCollector
  createSnapshotPipeline?: SnapshotPipelineFactory
  /** Override renderer construction (primarily for tests or custom backend wrappers). */
  createRenderer?: EngineRendererFactory
  /** Override `navigator.gpu` during capability detection (primarily for tests). */
  gpu?: EngineGpuLike | null
  /** Override the offscreen WebGL2 probe canvas during capability detection (primarily for tests). */
  probeCanvas?: RendererCapabilityCanvas | null
  /** Override wall-clock source in milliseconds (defaults to `performance.now`). */
  now?: () => number
  /** Drawing has stopped. Replace the engine and canvas after WebGPU device or WebGL2 context loss. */
  onDeviceLost?: (info: EngineDeviceLossInfo) => void
  onError?: (cause: unknown) => void
  /** The first frame callback or render pass that throws (defaults to `onError`). */
  onFrameError?: (cause: unknown) => void
}

/** Last engine submission. A new GPU recording is counted only in groups. */
export type RenderBundleStats = Readonly<{
  groups: number
  bundledDraws: number
  replayedGroups: number
  skippedReason?: 'unavailable' | 'bypassed' | 'no-beauty-pass' | 'no-stable-cell' | 'failed'
}>

export interface ViewerEngineContract {
  readonly renderBundleStats?: RenderBundleStats
  readonly canvas: HTMLCanvasElement
  readonly renderer: WebGPURenderer
  readonly scene: Scene
  readonly camera: Camera
  readonly compiledRoot: Group
  readonly islandRoot: Group
  readonly backend: EngineBackend | null
  readonly ready: Promise<void>
  readonly isReady: boolean
  readonly isDisposed: boolean
  readonly isDeviceLost: boolean

  resize(width: number, height: number, dpr?: number): void
  setMaxDpr(maxDpr: number): void
  setPixelRatio(dpr: number): void
  setCamera(camera: Camera): void
  setRenderMode(mode: EngineRenderMode): void
  setMaxFps(fps: number): void
  setPaused(paused: boolean): void
  setExternalLoop(external: boolean): void
  setRenderPass(pass: EngineRenderPass | null): void
  setTelemetry(telemetry: ViewportTelemetryCollector | undefined): void
  attachCameraControls(controls: unknown): () => void
  requestFrame(reason?: string): void
  holdFrames(reason?: string): () => void
  onFrame(phase: EngineFramePhase, fn: EngineFrameCallback): () => void
  /** Steps `work` between frames while an on-demand loop rests, until it returns false. */
  onRest(work: RestWork): () => void
  step(nowMs?: number): void
  invalidateShadows(urgency?: ShadowUrgency): void
  pick(ndcX: number, ndcY: number): PickHit[]
  getFrameDemandState(): EngineFrameDemandState
  getPerfCounters(): EnginePerfCounters
  captureSnapshot(opts?: SnapshotCaptureOptions): Promise<SnapshotCaptureResult>
  dispose(): Promise<void>
}

export type {
  FrameWorkBudget,
  Lease,
  ReadyView,
  ResidencyHandle,
  ResidencyProducer,
  RunSlice,
  SceneEpoch,
  SupportBounds,
  ViewerMode,
  ViewPose,
  ViewRequest,
  WorkPriority,
} from './stream-contracts'
