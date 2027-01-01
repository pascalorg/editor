/**
 * Plain TypeScript viewer engine entry (`@pascal-app/viewer/engine`).
 * Imports no React and no editor code.
 */

export { CompilerIdentityTable } from './compiler/identity'
export { RenderCompiler } from './compiler/render-compiler'
export { compiledSceneGeometry } from './compiler/scene-geometry'
export { CompilerStandIn } from './compiler/stand-in'
export type { CompilerPatch, CompilerPrimitive, CompilerSlot } from './compiler/types'
export { createEngineFrameClock, type EngineFrameClock } from './frame-clock'
export {
  DEFAULT_MAX_FPS,
  DEFAULT_REST_POLL_MS,
  FrameScheduler,
  type FrameSchedulerOptions,
  isDrawDisabledByQuery,
  normalizeMaxFps,
  watchEngineCameraControls,
} from './frame-scheduler'
export { EnginePerfCollector } from './perf-counters'
export {
  acquireEngineRenderer,
  installEngineEmptyDrawGuard,
  type ManagedRenderer,
  type ManagedRendererOptions,
} from './renderer-lifecycle'
export {
  ENGINE_FRAME_PHASES,
  type EngineBackend,
  type EngineBackendPreference,
  type EngineDeviceLossInfo,
  type EngineFrameCallback,
  type EngineFrameDemandState,
  type EngineFramePhase,
  type EngineGpuAdapterLike,
  type EngineGpuDeviceLike,
  type EngineGpuLike,
  type EnginePerfCounters,
  type EnginePerfTrackLine,
  type EngineRendererCreateParams,
  type EngineRendererFactory,
  type EngineRenderMode,
  type EngineRenderPass,
  type EngineWakeSource,
  type PickHit,
  type SnapshotCaptureOptions,
  type SnapshotEnvironmentOptions,
  type SnapshotPipelineFactory,
  type SnapshotPipelineParams,
  type ViewerEngineContract,
  type ViewerEngineOptions,
} from './types'
export { isCameraMoving } from './view-motion'
export { createViewerEngine, DEFAULT_MAX_DPR, ViewerEngine } from './viewer-engine'
