import type { Object3D } from 'three'
import type { WebGPURenderer } from 'three/webgpu'
import { type PerfCounterBucket, subscribePerfSamples } from '../lib/perf-tracks'
import type { EngineFrameDemandState, EnginePerfCounters, EnginePerfTrackLine } from './types'

const SAMPLE_INTERVAL_SECONDS = 0.5
const CENSUS_EVERY_TICKS = 4
const MAX_TRACK_LINES = 8
const RENDER_TRACKS = new Set(['gpu-render', 'gpu-queue', 'render-encode', 'frame-cpu'])

type Census = { meshes: number; lines: number; sprites: number; lights: number }

type RendererInfoLike = {
  autoReset?: boolean
  render?: { drawCalls?: number; triangles?: number }
  memory?: { geometries?: number; textures?: number; total?: number }
  reset?: () => void
}

/** Recurses only visible subtrees, matching `PerfMonitor`'s census rule. */
function countVisible(object: Object3D, out: Census): void {
  if (object.visible === false) return
  const candidate = object as Object3D & {
    isMesh?: boolean
    isLine?: boolean
    isLineSegments?: boolean
    isLineLoop?: boolean
    isSprite?: boolean
    isLight?: boolean
  }
  if (candidate.isMesh) out.meshes++
  else if (candidate.isLine || candidate.isLineSegments || candidate.isLineLoop) out.lines++
  else if (candidate.isSprite) out.sprites++
  else if (candidate.isLight) out.lights++

  const children = object.children
  for (let i = 0; i < children.length; i++) {
    countVisible(children[i]!, out)
  }
}

function readRendererInfo(renderer: WebGPURenderer | null): RendererInfoLike | undefined {
  return (renderer as unknown as { info?: RendererInfoLike } | null)?.info
}

function findPropertyDescriptor(obj: object, key: PropertyKey): PropertyDescriptor | undefined {
  let current: object | null = obj
  while (current !== null) {
    const desc = Object.getOwnPropertyDescriptor(current, key)
    if (desc) return desc
    current = Object.getPrototypeOf(current)
  }
  return undefined
}

function averageOf(bucket: PerfCounterBucket | undefined): number | null {
  if (!bucket || bucket.count === 0) return null
  return bucket.totalMs / bucket.count
}

/**
 * Per-engine performance counter collector compatible with `PerfMonitor`'s
 * `PerfStats` shape, without importing React or stealing global track drains.
 */
export class EnginePerfCollector {
  private totalFrames = 0
  private windowFrames = 0
  private windowElapsed = 0
  private tickCount = 0
  private hasCensus = false

  private windowDrawCalls = 0
  private windowTriangles = 0
  private windowFrameMs = 0
  private windowFrameMaxMs = 0
  private windowEncodeMs = 0
  private windowEncodeMaxMs = 0

  private pendingRenderStartDraws = 0
  private pendingRenderStartTriangles = 0
  private accumulatedResetDraws = 0
  private accumulatedResetTriangles = 0
  private resetObserved = false
  private restoreResetHook: (() => void) | null = null
  private lastFrameDrawCalls = 0
  private lastFrameTriangles = 0
  private lastFrameEncodeMs = 0

  private lastFps = 0
  private lastDrawCalls = 0
  private lastTriangles = 0
  private lastFrame = { ms: 0, max: 0 }
  private lastEncode = { ms: 0, max: 0 }
  private lastGpu = { ms: 0, max: 0, seen: false }
  private lastQueue = { ms: 0, max: 0 }
  private lastCensus: Census = { meshes: 0, lines: 0, sprites: 0, lights: 0 }
  private lastTracks: EnginePerfTrackLine[] = []

  private readonly trackBuckets = new Map<string, PerfCounterBucket>()
  private readonly unsubscribeSamples: () => void

  constructor() {
    this.unsubscribeSamples = subscribePerfSamples((track, ms) => {
      this.recordSample(track, ms)
    })
  }

  recordSample(track: string, ms: number): void {
    const bucket = this.trackBuckets.get(track)
    if (bucket) {
      bucket.totalMs += ms
      bucket.count += 1
      if (ms > bucket.maxMs) bucket.maxMs = ms
    } else {
      this.trackBuckets.set(track, { totalMs: ms, maxMs: ms, count: 1 })
    }
  }

  /**
   * Mirrors Three's internal animation loop reset at the start of a frame when
   * `info.autoReset` is enabled, before telemetry captures its frame baseline.
   * When a caller explicitly disabled `autoReset` (e.g. to accumulate across a
   * multi-frame window), leaves the renderer's counters untouched.
   */
  prepareFrame(renderer: WebGPURenderer | null): void {
    const info = readRendererInfo(renderer)
    if (info && info.autoReset !== false && typeof info.reset === 'function') {
      info.reset()
    }
  }

  beforeRender(renderer: WebGPURenderer | null): void {
    this.cancelRender()
    const info = readRendererInfo(renderer)
    const render = info?.render
    this.pendingRenderStartDraws = render?.drawCalls ?? 0
    this.pendingRenderStartTriangles = render?.triangles ?? 0
    this.accumulatedResetDraws = 0
    this.accumulatedResetTriangles = 0
    this.resetObserved = false

    // Temporarily observe `info.reset()` during the draw so per-render or
    // multi-pass resets are distinguished from zero-draw accumulation, even
    // when a pass resets and draws the exact same count as the previous frame.
    // Skip wrapping if `reset` is non-writable, getter-only, or otherwise cannot
    // be safely assigned — telemetry must never abort rendering.
    if (info) {
      try {
        const ownReset = Object.getOwnPropertyDescriptor(info, 'reset')
        const resetDescriptor = ownReset ?? findPropertyDescriptor(info, 'reset')
        const canWrapReset =
          resetDescriptor !== undefined &&
          resetDescriptor.writable === true &&
          typeof resetDescriptor.value === 'function' &&
          (ownReset !== undefined || Object.isExtensible(info))
        if (canWrapReset) {
          const originalReset = resetDescriptor.value as () => void
          const collector = this
          info.reset = function (this: unknown, ...args: []) {
            const currentDraws = info.render?.drawCalls ?? 0
            const currentTriangles = info.render?.triangles ?? 0
            if (!collector.resetObserved) {
              collector.accumulatedResetDraws += Math.max(
                0,
                currentDraws - collector.pendingRenderStartDraws,
              )
              collector.accumulatedResetTriangles += Math.max(
                0,
                currentTriangles - collector.pendingRenderStartTriangles,
              )
              collector.resetObserved = true
            } else {
              collector.accumulatedResetDraws += currentDraws
              collector.accumulatedResetTriangles += currentTriangles
            }
            return originalReset.apply(this, args)
          }
          this.restoreResetHook = () => {
            if (ownReset) {
              if (ownReset.configurable) {
                Object.defineProperty(info, 'reset', ownReset)
              } else {
                info.reset = originalReset
              }
            } else {
              delete info.reset
            }
          }
        }
      } catch {
        // Telemetry hook is best-effort; never abort rendering.
        this.restoreResetHook = null
      }
    }
  }

  cancelRender(): void {
    if (!this.restoreResetHook) return
    const restore = this.restoreResetHook
    this.restoreResetHook = null
    try {
      restore()
    } catch {
      // Telemetry restoration must never abort or mask rendering errors.
    }
  }

  afterRender(renderer: WebGPURenderer | null, encodeMs: number): void {
    this.cancelRender()
    const info = readRendererInfo(renderer)
    const render = info?.render
    const afterDraws = render?.drawCalls ?? 0
    const afterTriangles = render?.triangles ?? 0

    if (this.resetObserved) {
      this.lastFrameDrawCalls = this.accumulatedResetDraws + afterDraws
      this.lastFrameTriangles = this.accumulatedResetTriangles + afterTriangles
    } else if (info?.autoReset === true && typeof info.reset !== 'function') {
      this.lastFrameDrawCalls = afterDraws
      this.lastFrameTriangles = afterTriangles
    } else {
      this.lastFrameDrawCalls =
        afterDraws >= this.pendingRenderStartDraws
          ? afterDraws - this.pendingRenderStartDraws
          : afterDraws
      this.lastFrameTriangles =
        afterTriangles >= this.pendingRenderStartTriangles
          ? afterTriangles - this.pendingRenderStartTriangles
          : afterTriangles
    }
    this.lastFrameEncodeMs = encodeMs
  }

  skipRender(): void {
    this.lastFrameDrawCalls = 0
    this.lastFrameTriangles = 0
    this.lastFrameEncodeMs = 0
  }

  recordFrame(dt: number, frameMs: number, scene: Object3D): void {
    this.totalFrames++
    this.windowFrames++
    this.windowElapsed += dt
    this.windowDrawCalls += this.lastFrameDrawCalls
    this.windowTriangles += this.lastFrameTriangles
    this.windowFrameMs += frameMs
    if (frameMs > this.windowFrameMaxMs) this.windowFrameMaxMs = frameMs
    this.windowEncodeMs += this.lastFrameEncodeMs
    if (this.lastFrameEncodeMs > this.windowEncodeMaxMs) {
      this.windowEncodeMaxMs = this.lastFrameEncodeMs
    }

    if (this.windowElapsed >= SAMPLE_INTERVAL_SECONDS) {
      this.flushWindow(scene)
    }
  }

  snapshot(
    renderer: WebGPURenderer | null,
    scene: Object3D,
    frameDemand: EngineFrameDemandState,
  ): EnginePerfCounters {
    if (!this.hasCensus) {
      this.refreshCensus(scene)
    }
    const info = readRendererInfo(renderer)
    const memory = info?.memory ?? {}
    const heapBytes =
      (performance as unknown as { memory?: { usedJSHeapSize?: number } }).memory?.usedJSHeapSize ??
      0

    // Before the first 0.5 s window closes, surface the current in-progress window
    // averages so callers reading after one `step()` see live readings instead of zeros.
    const useLiveWindow = this.tickCount === 0 && this.windowFrames > 0
    const framesInWindow = Math.max(1, this.windowFrames)
    const fps = useLiveWindow
      ? this.windowElapsed > 0
        ? Math.round(this.windowFrames / this.windowElapsed)
        : 0
      : this.lastFps
    const frameMs = useLiveWindow ? this.windowFrameMs / framesInWindow : this.lastFrame.ms
    const frameMaxMs = useLiveWindow ? this.windowFrameMaxMs : this.lastFrame.max
    const encodeMs = useLiveWindow ? this.windowEncodeMs / framesInWindow : this.lastEncode.ms
    const encodeMaxMs = useLiveWindow ? this.windowEncodeMaxMs : this.lastEncode.max
    const drawCalls = useLiveWindow
      ? Math.round(this.windowDrawCalls / framesInWindow)
      : this.lastDrawCalls
    const triangles = useLiveWindow ? this.windowTriangles / framesInWindow : this.lastTriangles
    const liveGpuBucket = useLiveWindow ? this.trackBuckets.get('gpu-render') : undefined
    const liveGpuAvg = averageOf(liveGpuBucket)
    const liveQueueBucket = useLiveWindow ? this.trackBuckets.get('gpu-queue') : undefined
    const liveQueueAvg = averageOf(liveQueueBucket)
    const gpuMs = liveGpuAvg !== null ? liveGpuAvg : this.lastGpu.ms
    const gpuMaxMs = liveGpuAvg !== null ? (liveGpuBucket?.maxMs ?? 0) : this.lastGpu.max
    const gpuTracked = liveGpuAvg !== null ? true : this.lastGpu.seen
    const queueMs = liveQueueAvg !== null ? liveQueueAvg : this.lastQueue.ms
    const queueMaxMs = liveQueueAvg !== null ? (liveQueueBucket?.maxMs ?? 0) : this.lastQueue.max
    const tracks = useLiveWindow ? this.readTracks() : this.lastTracks.map((line) => ({ ...line }))

    return {
      frames: this.totalFrames,
      fps,
      frameMs,
      frameMaxMs,
      encodeMs,
      encodeMaxMs,
      gpuMs,
      gpuMaxMs,
      gpuTracked,
      queueMs,
      queueMaxMs,
      drawCalls,
      triangles,
      geometries: memory.geometries ?? 0,
      textures: memory.textures ?? 0,
      gpuBytes: memory.total ?? 0,
      heapBytes,
      meshes: this.lastCensus.meshes,
      lines: this.lastCensus.lines,
      sprites: this.lastCensus.sprites,
      lights: this.lastCensus.lights,
      tracks,
      frameDemand,
    }
  }

  dispose(): void {
    this.cancelRender()
    this.unsubscribeSamples()
    this.trackBuckets.clear()
  }

  private refreshCensus(scene: Object3D): void {
    const census: Census = { meshes: 0, lines: 0, sprites: 0, lights: 0 }
    countVisible(scene, census)
    this.lastCensus = census
    this.hasCensus = true
  }

  private readTracks(): EnginePerfTrackLine[] {
    return [...this.trackBuckets.entries()]
      .filter(([name, bucket]) => !RENDER_TRACKS.has(name) && bucket.count > 0)
      .map(([name, bucket]) => ({
        name,
        totalMs: bucket.totalMs,
        count: bucket.count,
        maxMs: bucket.maxMs,
      }))
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, MAX_TRACK_LINES)
  }

  private flushWindow(scene: Object3D): void {
    this.tickCount++
    const count = Math.max(1, this.windowFrames)
    this.lastFps = Math.round(this.windowFrames / this.windowElapsed)
    this.lastDrawCalls = Math.round(this.windowDrawCalls / count)
    this.lastTriangles = this.windowTriangles / count
    this.lastFrame = { ms: this.windowFrameMs / count, max: this.windowFrameMaxMs }
    this.lastEncode = { ms: this.windowEncodeMs / count, max: this.windowEncodeMaxMs }

    const gpuAvg = averageOf(this.trackBuckets.get('gpu-render'))
    if (gpuAvg !== null) {
      this.lastGpu = {
        ms: gpuAvg,
        max: this.trackBuckets.get('gpu-render')?.maxMs ?? 0,
        seen: true,
      }
    }
    const queueAvg = averageOf(this.trackBuckets.get('gpu-queue'))
    if (queueAvg !== null) {
      this.lastQueue = {
        ms: queueAvg,
        max: this.trackBuckets.get('gpu-queue')?.maxMs ?? 0,
      }
    }

    if (this.tickCount % CENSUS_EVERY_TICKS === 1) {
      this.refreshCensus(scene)
    }
    this.lastTracks = this.readTracks()
    this.trackBuckets.clear()

    this.windowFrames = 0
    this.windowElapsed = 0
    this.windowDrawCalls = 0
    this.windowTriangles = 0
    this.windowFrameMs = 0
    this.windowFrameMaxMs = 0
    this.windowEncodeMs = 0
    this.windowEncodeMaxMs = 0
  }
}
