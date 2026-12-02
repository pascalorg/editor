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
  render?: { drawCalls?: number; triangles?: number }
  memory?: { geometries?: number; textures?: number; total?: number }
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
      const bucket = this.trackBuckets.get(track)
      if (bucket) {
        bucket.totalMs += ms
        bucket.count += 1
        if (ms > bucket.maxMs) bucket.maxMs = ms
      } else {
        this.trackBuckets.set(track, { totalMs: ms, maxMs: ms, count: 1 })
      }
    })
  }

  beforeRender(renderer: WebGPURenderer | null): void {
    const render = readRendererInfo(renderer)?.render
    this.pendingRenderStartDraws = render?.drawCalls ?? 0
    this.pendingRenderStartTriangles = render?.triangles ?? 0
  }

  afterRender(renderer: WebGPURenderer | null, encodeMs: number): void {
    const render = readRendererInfo(renderer)?.render
    const afterDraws = render?.drawCalls ?? 0
    const afterTriangles = render?.triangles ?? 0
    // Supports both `autoReset: true` (renderer clears before draw) and `autoReset: false`.
    this.lastFrameDrawCalls =
      afterDraws >= this.pendingRenderStartDraws
        ? afterDraws - this.pendingRenderStartDraws
        : afterDraws
    this.lastFrameTriangles =
      afterTriangles >= this.pendingRenderStartTriangles
        ? afterTriangles - this.pendingRenderStartTriangles
        : afterTriangles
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
    const tracks = useLiveWindow ? this.readTracks() : this.lastTracks.map((line) => ({ ...line }))

    return {
      frames: this.totalFrames,
      fps,
      frameMs,
      frameMaxMs,
      encodeMs,
      encodeMaxMs,
      gpuMs: this.lastGpu.ms,
      gpuMaxMs: this.lastGpu.max,
      gpuTracked: this.lastGpu.seen,
      queueMs: this.lastQueue.ms,
      queueMaxMs: this.lastQueue.max,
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
