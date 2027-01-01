// Per-pass GPU time for `?perf`: splits three's per-frame WebGPU timestamp total (`gpu-render`)
// into the scene, shadow, outline and post-processing passes, so a slower frame shows which
// pass grew. Each render pass three encodes gets a timestamp uid; the renderer's inspector hook
// sees that uid with the pass's camera and target before the pass draws, which is where it is
// classified. After a resolve, the pool's per-uid durations are summed per class for the frame
// three reported. Without timestamp queries nothing is installed and no pass sample exists.

import {
  beginGpuComputeFrame,
  type ComputeTimedRenderer,
  disposeGpuComputeTiming,
  endGpuComputeFrame,
  installGpuComputeTiming,
} from './gpu-compute-timing'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import {
  installGpuPipelineDiagnostics,
  resetGpuPipelineDiagnostics,
} from './gpu-pipeline-diagnostics'
import {
  type GpuUploadRegistry,
  gpuResourceLabel,
  installGpuUploadSources,
  recordGpuUpload,
  resetGpuUploads,
  type UploadRenderer,
} from './gpu-upload-sources'
import { pendingPerfWork } from './perf-pending-work'

export { readGpuPipelineDiagnostics, setGpuCaptureActive } from './gpu-pipeline-diagnostics'

export const GPU_PASSES = ['scene', 'shadow', 'outline', 'post'] as const
export type GpuPass = (typeof GPU_PASSES)[number]
export type GpuPassTimes = Record<GpuPass, number>

/** The perf-tracks track each pass's samples land on. */
export const GPU_PASS_TRACKS: Record<GpuPass, string> = {
  scene: 'gpu-scene',
  shadow: 'gpu-shadow',
  outline: 'gpu-outline',
  post: 'gpu-post',
}

let label: GpuPass | null = null

/** Attributes the passes encoded until the matching {@link leaveGpuPass} to `pass`. */
export function enterGpuPass(pass: GpuPass): GpuPass | null {
  const previous = label
  label = pass
  return previous
}

export function leaveGpuPass(previous: GpuPass | null): void {
  label = previous
}

type PassCamera = {
  isOrthographicCamera?: boolean
  left?: number
  right?: number
  top?: number
  bottom?: number
  near?: number
  far?: number
}
type PassTarget = { texture?: { name?: string } } | null | undefined

/** A fullscreen quad (three's QuadMesh camera): post-processing, unless a label says otherwise. */
function isQuadCamera(camera: PassCamera | null | undefined): boolean {
  return (
    camera?.isOrthographicCamera === true &&
    camera.left === -1 &&
    camera.right === 1 &&
    camera.top === 1 &&
    camera.bottom === -1 &&
    camera.near === 0 &&
    camera.far === 1
  )
}

/** Which pass a render belongs to, from its camera and target and the active label. */
export function classifyGpuPass(
  camera: PassCamera | null | undefined,
  target: PassTarget,
  scene?: { material?: { name?: string } },
): GpuPass {
  const name = target?.texture?.name
  // three names its shadow map targets, including the VSM blur targets.
  if (scene?.material?.name?.startsWith('VSM')) return 'shadow'
  if (name === 'ShadowMap' || name === 'PointShadowMap' || name?.startsWith('VSM')) return 'shadow'
  if (name === 'PascalLayer') return 'post'
  if (label) return label
  return isQuadCamera(camera) ? 'post' : 'scene'
}

export type TimestampInterval = readonly [bigint, bigint]

/**
 * Sums non-overlapping duration in milliseconds of `[startNs, endNs]` GPU timestamp intervals.
 * Overlapping passes (common on tile/parallel GPUs like Apple Metal for multi-pass bloom) are
 * merged into their active union instead of double-counting overlapping time.
 */
export function mergeTimestampIntervalsMs(intervals: ReadonlyArray<TimestampInterval>): number {
  const valid: TimestampInterval[] = []
  for (const interval of intervals) {
    if (interval[1] > interval[0]) valid.push(interval)
  }
  if (valid.length === 0) return 0
  valid.sort((a, b) =>
    a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0,
  )
  let totalNs = BigInt(0)
  let [curStart, curEnd] = valid[0]!
  for (let i = 1; i < valid.length; i++) {
    const [start, end] = valid[i]!
    if (start <= curEnd) {
      if (end > curEnd) curEnd = end
    } else {
      totalNs += curEnd - curStart
      curStart = start
      curEnd = end
    }
  }
  totalNs += curEnd - curStart
  return Number(totalNs) / 1e6
}

type TimestampPool = {
  timestamps?: Map<string, number>
  queryOffsets?: Map<string, unknown>
  intervals?: Map<string, TimestampInterval>
  resultBuffer?: {
    getMappedRange?: (offset?: number, size?: number) => ArrayBuffer
  }
  _resolveQueries?: (() => Promise<number>) & { __pascalIntervalWrapped?: boolean }
}
type TimedRenderer = {
  inspector?: {
    beginRender?(uid: string, scene: any, camera: any, target: any): unknown
  }
  backend?: {
    trackTimestamp?: boolean
    timestampQueryPool?: { render?: TimestampPool }
    updateTimeStampUID?: (context: object) => void
    get?: (context: object) => { timestampUID?: string }
    device?: object
  }
}

const UID = /^r:\d+:.+:f(\d+)$/
const MAX_PENDING = 4096

export type GpuFrameSample = {
  id: number
  submittedAt: number
  resolvedAt: number
  passes: GpuPassTimes
  sumMs: number
  spans?: GpuPassTimes
  spanMs?: number
  passCount: number
}
type FrameTiming = {
  id: number
  submittedAt: number
  expected: Set<string>
  values: Map<string, number>
  intervals: Map<string, TimestampInterval>
}
type Timer = {
  passes: Map<string, GpuPass>
  lastFrame: number
  lastFrameSpanMs: number | null
  intervals: Map<string, TimestampInterval>
  restorePool?: () => void
  current?: FrameTiming
  frames: Map<number, FrameTiming>
  uidFrames: Map<string, FrameTiming>
  sampleIds: Set<number>
  restore?: () => void
}
let frameSequence = 0
let droppedFrames = 0
const flushers = new Map<object, () => Promise<void>>()
export function setGpuFrameFlush(renderer: object, flush: () => Promise<void>): void {
  flushers.set(renderer, flush)
}
export async function flushGpuFrameSamples(): Promise<void> {
  await Promise.all([...flushers.values()].map((flush) => flush()))
}
export function gpuFrameDiagnostics() {
  let incompleteFrames = 0
  for (const timer of liveTimers.values()) incompleteFrames += timer.frames.size
  return { droppedFrames, incompleteFrames }
}
const liveTimers = new Map<object, Timer>()
export function disposeGpuFrameTiming(renderer: object): void {
  disposeGpuComputeTiming(renderer)
  const timer = timers.get(renderer)
  if (timer) for (const frame of [...timer.frames.values()]) dropFrame(timer, frame)
  if (timer) {
    timer.restore?.()
    for (let i = gpuFrames.length - 1; i >= 0; i--)
      if (timer.sampleIds.has(gpuFrames[i]!.id)) gpuFrames.splice(i, 1)
    timer.sampleIds.clear()
  }
  const device = (renderer as TimedRenderer).backend?.device
  if (device) {
    for (const pending of pipelineJobs.get(device) ?? []) pending.set(false)
    pipelineJobs.delete(device)
  }
  timers.delete(renderer)
  liveTimers.delete(renderer)
  flushers.delete(renderer)
}
function dropFrame(timer: Timer, frame: FrameTiming): void {
  droppedFrames++
  for (const uid of frame.expected) {
    if (timer.uidFrames.get(uid) !== frame) continue
    timer.uidFrames.delete(uid)
    timer.passes.delete(uid)
  }
  timer.frames.delete(frame.id)
  if (timer.current === frame) timer.current = undefined
}
const gpuFrames: GpuFrameSample[] = []

function readInterval(
  timer: Timer,
  pool: TimestampPool | undefined,
  uid: string,
): TimestampInterval | undefined {
  return timer.intervals.get(uid) ?? pool?.intervals?.get(uid)
}

/**
 * Three creates `timestampQueryPool.render` lazily on first render, so attach the query interval
 * hook idempotently whenever `pool` is present. Capturing raw `[startNs, endNs]` endpoints lets
 * pass buckets merge overlapping intervals without editing `three`.
 */
function attachIntervalCapture(timer: Timer, renderer: TimedRenderer): void {
  const pool = renderer.backend?.timestampQueryPool?.render
  if (
    !pool ||
    typeof pool._resolveQueries !== 'function' ||
    pool._resolveQueries.__pascalIntervalWrapped
  )
    return
  const originalResolve = pool._resolveQueries
  const wrappedResolve: NonNullable<TimestampPool['_resolveQueries']> = async function (
    this: TimestampPool,
  ) {
    const offsets = this.queryOffsets instanceof Map ? new Map(this.queryOffsets) : null
    const buffer = this.resultBuffer
    const originalGetMappedRange = buffer?.getMappedRange
    if (offsets && buffer && typeof originalGetMappedRange === 'function') {
      buffer.getMappedRange = function (offset?: number, size?: number) {
        const range = originalGetMappedRange.call(this, offset, size)
        try {
          const times = new BigUint64Array(range)
          timer.intervals.clear()
          for (const [uid, rawOffset] of offsets) {
            if (typeof rawOffset !== 'number') continue
            const start = times[rawOffset]
            const end = times[rawOffset + 1]
            if (start !== undefined && end !== undefined) {
              timer.intervals.set(uid, [start, end])
            }
          }
        } finally {
          buffer.getMappedRange = originalGetMappedRange
        }
        return range
      }
    }
    try {
      return await originalResolve.call(this)
    } finally {
      if (buffer && originalGetMappedRange && buffer.getMappedRange !== originalGetMappedRange) {
        buffer.getMappedRange = originalGetMappedRange
      }
    }
  }
  wrappedResolve.__pascalIntervalWrapped = true
  pool._resolveQueries = wrappedResolve
  const prevRestorePool = timer.restorePool
  timer.restorePool = () => {
    prevRestorePool?.()
    if (pool._resolveQueries === wrappedResolve) {
      pool._resolveQueries = originalResolve
    }
  }
}

/** One engine draw, including all nested scene/shadow/post render calls. */
export function beginGpuTimingFrame(renderer: TimedRenderer, submittedAt: number): void {
  beginGpuComputeFrame(renderer as unknown as ComputeTimedRenderer, submittedAt)
  if (!installGpuPassTiming(renderer)) return
  const timer = timers.get(renderer)!
  const frame: FrameTiming = {
    id: ++frameSequence,
    submittedAt,
    expected: new Set(),
    values: new Map(),
    intervals: new Map(),
  }
  timer.current = frame
  timer.frames.set(frame.id, frame)
  if (timer.frames.size > 256) {
    const oldest = timer.frames.values().next().value!
    dropFrame(timer, oldest)
  }
}

/** Stop attributing offscreen/preload renders to the engine draw. */
export function endGpuTimingFrame(renderer: TimedRenderer, submittedAt?: number): void {
  endGpuComputeFrame(renderer as unknown as ComputeTimedRenderer, submittedAt)
  const timer = timers.get(renderer)
  if (timer) {
    if (timer.current && submittedAt !== undefined) timer.current.submittedAt = submittedAt
    timer.current = undefined
  }
}

/** Bounded history; source submission time, not asynchronous resolve time, defines windows. */
export function readGpuFrameSamples(from = 0, to = Infinity): GpuFrameSample[] {
  return gpuFrames.filter((frame) => frame.submittedAt >= from && frame.submittedAt <= to)
}
/** Preserve every complete engine frame in a resolve, rather than just its latest Three frame. */
export function collectGpuFrameSamples(renderer: TimedRenderer): void {
  const timer = timers.get(renderer)
  if (!timer) return
  attachIntervalCapture(timer, renderer)
  const pool = renderer.backend?.timestampQueryPool?.render
  const timestamps = pool?.timestamps
  if (!(timestamps instanceof Map)) return
  for (const [uid, ms] of timestamps) {
    const frame = timer.uidFrames.get(uid)
    if (frame && Number.isFinite(ms) && ms >= 0) {
      frame.values.set(uid, ms)
      const interval = readInterval(timer, pool, uid)
      if (interval) frame.intervals.set(uid, interval)
    }
  }
  for (const frame of timer.frames.values()) {
    if (!frame.expected.size || frame.values.size !== frame.expected.size) {
      const queued = pool?.queryOffsets
      if (
        queued &&
        frame !== timer.current &&
        [...frame.expected].some((uid) => !frame.values.has(uid) && !queued.has(uid))
      )
        dropFrame(timer, frame)
      continue
    }
    const passes: GpuPassTimes = { scene: 0, shadow: 0, outline: 0, post: 0 }
    const bucketIntervals: Record<GpuPass, TimestampInterval[]> = {
      scene: [],
      shadow: [],
      outline: [],
      post: [],
    }
    const hasAllIntervals = frame.intervals.size > 0 && frame.intervals.size === frame.values.size
    for (const [uid, ms] of frame.values) {
      const pass = timer.passes.get(uid)!
      passes[pass] += ms
      if (hasAllIntervals) {
        const interval = frame.intervals.get(uid)
        if (interval) bucketIntervals[pass].push(interval)
      }
      timer.uidFrames.delete(uid)
      timer.passes.delete(uid)
    }
    const spans = hasAllIntervals
      ? {
          scene: mergeTimestampIntervalsMs(bucketIntervals.scene),
          shadow: mergeTimestampIntervalsMs(bucketIntervals.shadow),
          outline: mergeTimestampIntervalsMs(bucketIntervals.outline),
          post: mergeTimestampIntervalsMs(bucketIntervals.post),
        }
      : undefined
    const spanMs = hasAllIntervals
      ? mergeTimestampIntervalsMs([...frame.intervals.values()])
      : undefined
    const sample: GpuFrameSample = {
      id: frame.id,
      submittedAt: frame.submittedAt,
      resolvedAt: performance.now(),
      passes,
      sumMs: GPU_PASSES.reduce((sum, pass) => sum + passes[pass], 0),
      ...(spans ? { spans } : {}),
      ...(spanMs !== undefined ? { spanMs } : {}),
      passCount: frame.expected.size,
    }
    timer.sampleIds.add(sample.id)
    if (timer.sampleIds.size > 4096) timer.sampleIds.delete(timer.sampleIds.values().next().value!)
    gpuFrames.push(sample)
    if (gpuFrames.length > 4096) gpuFrames.shift()
    timer.frames.delete(frame.id)
  }
}
const timers = new WeakMap<object, Timer>()

/**
 * Classifies every render pass `renderer` encodes from now on. Returns false, and installs
 * nothing, when the backend does not track timestamps.
 */
export function installGpuPassTiming(renderer: TimedRenderer): boolean {
  installGpuComputeTiming(renderer as unknown as ComputeTimedRenderer)
  const existing = timers.get(renderer)
  if (existing) {
    attachIntervalCapture(existing, renderer)
    return true
  }
  const inspector = renderer.inspector
  if (renderer.backend?.trackTimestamp !== true || typeof inspector?.beginRender !== 'function')
    return false
  const timer: Timer = {
    passes: new Map(),
    lastFrame: -1,
    lastFrameSpanMs: null,
    intervals: new Map(),
    frames: new Map(),
    uidFrames: new Map(),
    sampleIds: new Set(),
  }
  timers.set(renderer, timer)
  if (PERF_OVERLAY_ENABLED) liveTimers.set(renderer, timer)
  attachIntervalCapture(timer, renderer)
  const originalBegin = inspector.beginRender
  const begin = originalBegin.bind(inspector)
  const backend = renderer.backend
  const update = backend?.updateTimeStampUID
  let uidSequence = 0
  if (PERF_OVERLAY_ENABLED && backend?.get && update) {
    backend.updateTimeStampUID = function (context) {
      update.call(this, context)
      const data = this.get!(context)
      if (data.timestampUID?.startsWith('r:'))
        data.timestampUID = data.timestampUID.replace(/^r:\d+:/, `r:${++uidSequence}:`)
    }
  }
  timer.restore = () => {
    timer.restorePool?.()
    inspector.beginRender = originalBegin
    if (backend && update) backend.updateTimeStampUID = update
  }
  inspector.beginRender = (uid, scene, camera, target) => {
    attachIntervalCapture(timer, renderer)
    if (typeof uid === 'string') {
      if (timer.passes.size >= MAX_PENDING) {
        for (const frame of [...timer.frames.values()]) {
          if (frame !== timer.current) dropFrame(timer, frame)
        }
        for (const key of timer.passes.keys()) {
          if (!timer.uidFrames.has(key)) timer.passes.delete(key)
        }
      }
      const previous = timer.uidFrames.get(uid)
      if (previous && previous !== timer.current) dropFrame(timer, previous)
      timer.passes.set(
        uid,
        classifyGpuPass(
          camera as PassCamera,
          target as PassTarget,
          scene as { material?: { name?: string } },
        ),
      )
      if (timer.current) {
        timer.current.expected.add(uid)
        timer.uidFrames.set(uid, timer.current)
      }
    }
    return begin(uid, scene, camera, target)
  }
  return true
}

/**
 * Per-pass GPU milliseconds of the latest frame in the pool's last resolve, or null when that
 * frame was already read or nothing was resolved. Merges overlapping GPU intervals per pass when
 * timestamp endpoints are captured, and records the frame's merged active span for `readGpuFrameSpanMs`.
 */
export function readGpuPassTimes(renderer: TimedRenderer): GpuPassTimes | null {
  const timer = timers.get(renderer)
  if (!timer) return null
  attachIntervalCapture(timer, renderer)
  const pool = renderer.backend?.timestampQueryPool?.render
  const timestamps = pool?.timestamps
  if (!(timestamps instanceof Map)) return null
  let frame = -1
  for (const uid of timestamps.keys()) {
    const match = UID.exec(uid)
    if (match) frame = Math.max(frame, Number(match[1]))
  }
  if (frame <= timer.lastFrame) return null
  timer.lastFrame = frame
  const fallbackSums: GpuPassTimes = { scene: 0, shadow: 0, outline: 0, post: 0 }
  const bucketIntervals: Record<GpuPass, TimestampInterval[]> = {
    scene: [],
    shadow: [],
    outline: [],
    post: [],
  }
  const allIntervals: TimestampInterval[] = []
  let anyMissingInterval = false
  for (const [uid, ms] of timestamps) {
    const match = UID.exec(uid)
    if (!match) continue
    const pass = timer.passes.get(uid)
    if (!timer.uidFrames.has(uid)) timer.passes.delete(uid)
    if (Number(match[1]) !== frame || !pass || !(Number.isFinite(ms) && ms >= 0)) continue
    const interval = readInterval(timer, pool, uid)
    if (interval) {
      bucketIntervals[pass].push(interval)
      allIntervals.push(interval)
    } else {
      fallbackSums[pass] += ms
      anyMissingInterval = true
    }
  }
  timer.lastFrameSpanMs =
    allIntervals.length > 0 && !anyMissingInterval ? mergeTimestampIntervalsMs(allIntervals) : null
  return {
    scene: mergeTimestampIntervalsMs(bucketIntervals.scene) + fallbackSums.scene,
    shadow: mergeTimestampIntervalsMs(bucketIntervals.shadow) + fallbackSums.shadow,
    outline: mergeTimestampIntervalsMs(bucketIntervals.outline) + fallbackSums.outline,
    post: mergeTimestampIntervalsMs(bucketIntervals.post) + fallbackSums.post,
  }
}

/** Merged non-overlapping GPU span (ms) of the last frame read by `readGpuPassTimes`, if captured. */
export function readGpuFrameSpanMs(renderer: TimedRenderer): number | null {
  return timers.get(renderer)?.lastFrameSpanMs ?? null
}

/**
 * Cumulative GPU work counters for `?perf`: WebGPU pipeline builds, buffer/texture uploads,
 * and node-batch churn. Gesture receipts diff snapshots around each action so a slow settle
 * shows whether GPU-queue waits came from new pipelines, re-uploads, or batch rebuilds.
 * Nothing is wrapped and batch hooks return immediately when `?perf` is off.
 */
export type GpuWorkCounters = {
  renderPipelines: number
  computePipelines: number
  buffersCreated: number
  bytesUploaded: number
  batchReleases: number
  batchMerges: number
  batchRebuilds: number
}

type BufferSourceLike = { byteLength: number }
type GpuBufferDescriptorLike = { size?: number; mappedAtCreation?: boolean } | null | undefined
type GpuImageDataLayoutLike =
  | { offset?: number; bytesPerRow?: number; rowsPerImage?: number }
  | null
  | undefined
type GpuExtent3DLike =
  | Iterable<number>
  | { width?: number; height?: number; depthOrArrayLayers?: number }
  | null
  | undefined

export type GpuWorkQueueLike = {
  writeBuffer?: (
    buffer: unknown,
    bufferOffset: number,
    data: BufferSourceLike,
    dataOffset?: number,
    size?: number,
  ) => unknown
  writeTexture?: (
    destination: unknown,
    data: BufferSourceLike,
    dataLayout: GpuImageDataLayoutLike,
    size: GpuExtent3DLike,
  ) => unknown
  copyExternalImageToTexture?: (
    source: unknown,
    destination: { texture?: { format?: string } } | null | undefined,
    copySize: GpuExtent3DLike,
  ) => unknown
}

export type GpuWorkDeviceLike = {
  createRenderPipeline?: (descriptor: unknown) => unknown
  createRenderPipelineAsync?: (descriptor: unknown) => unknown
  createComputePipeline?: (descriptor: unknown) => unknown
  createComputePipelineAsync?: (descriptor: unknown) => unknown
  createBuffer?: (descriptor: GpuBufferDescriptorLike) => unknown
  queue?: GpuWorkQueueLike | null
}

export type GpuWorkTarget =
  | GpuWorkDeviceLike
  | (UploadRenderer & { backend?: { device?: GpuWorkDeviceLike | null } | null })

let gpuWorkActive = PERF_OVERLAY_ENABLED
const gpuWorkCounters = zeroGpuWorkCounters()
const wrappedWorkDevices = new WeakSet<object>()
const wrappedWorkQueues = new WeakSet<object>()

export function zeroGpuWorkCounters(): GpuWorkCounters {
  return {
    renderPipelines: 0,
    computePipelines: 0,
    buffersCreated: 0,
    bytesUploaded: 0,
    batchReleases: 0,
    batchMerges: 0,
    batchRebuilds: 0,
  }
}

/** Snapshot of cumulative GPU work counters since page load (or last reset). */
export function readGpuWorkCounters(): GpuWorkCounters {
  return { ...gpuWorkCounters }
}

/** Non-negative per-counter delta between two snapshots. */
export function diffGpuWorkCounters(
  before: GpuWorkCounters,
  after: GpuWorkCounters,
): GpuWorkCounters {
  return {
    renderPipelines: Math.max(0, after.renderPipelines - before.renderPipelines),
    computePipelines: Math.max(0, after.computePipelines - before.computePipelines),
    buffersCreated: Math.max(0, after.buffersCreated - before.buffersCreated),
    bytesUploaded: Math.max(0, after.bytesUploaded - before.bytesUploaded),
    batchReleases: Math.max(0, after.batchReleases - before.batchReleases),
    batchMerges: Math.max(0, after.batchMerges - before.batchMerges),
    batchRebuilds: Math.max(0, after.batchRebuilds - before.batchRebuilds),
  }
}

/** Resets cumulative counters and restores the `?perf` gate (for tests). */
export function resetGpuWorkCounters(): void {
  resetGpuUploads()
  resetGpuPipelineDiagnostics()
  gpuWorkActive = PERF_OVERLAY_ENABLED
  Object.assign(gpuWorkCounters, zeroGpuWorkCounters())
}

/** Increments the node-batch release counter; no-op when `?perf` is off. */
export function recordPerfBatchRelease(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchReleases += count
}

/** Increments the node-batch merge counter; no-op when `?perf` is off. */
export function recordPerfBatchMerge(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchMerges += count
}

/** Increments the BatchedMesh rebuild counter; no-op when `?perf` is off. */
export function recordPerfBatchRebuild(count = 1): void {
  if (!gpuWorkActive || count <= 0) return
  gpuWorkCounters.batchRebuilds += count
}

function writeBufferBytes(
  data: BufferSourceLike | null | undefined,
  dataOffset?: number,
  size?: number,
): number {
  if (!data || typeof data.byteLength !== 'number' || !Number.isFinite(data.byteLength)) return 0
  // Per WebGPU spec, TypedArrays count dataOffset and size in elements; ArrayBuffer and DataView use bytes.
  const elementSize =
    ArrayBuffer.isView(data) &&
    'BYTES_PER_ELEMENT' in data &&
    typeof (data as { BYTES_PER_ELEMENT?: unknown }).BYTES_PER_ELEMENT === 'number'
      ? (data as { BYTES_PER_ELEMENT: number }).BYTES_PER_ELEMENT
      : 1
  const offsetElements =
    typeof dataOffset === 'number' && Number.isFinite(dataOffset) && dataOffset > 0 ? dataOffset : 0
  const available = Math.max(0, data.byteLength - offsetElements * elementSize)
  if (size === undefined) return available
  if (typeof size !== 'number' || !Number.isFinite(size) || size <= 0) return 0
  return Math.min(available, size * elementSize)
}

function extentDimensions(extent: GpuExtent3DLike): {
  width: number
  height: number
  depth: number
} {
  if (!extent) return { width: 0, height: 0, depth: 0 }
  if (
    Array.isArray(extent) ||
    typeof (extent as Iterable<number>)[Symbol.iterator] === 'function'
  ) {
    const [w = 0, h = 1, d = 1] = extent as Iterable<number>
    return {
      width: Number.isFinite(w) && w > 0 ? w : 0,
      height: Number.isFinite(h) && h > 0 ? h : 1,
      depth: Number.isFinite(d) && d > 0 ? d : 1,
    }
  }
  const obj = extent as { width?: number; height?: number; depthOrArrayLayers?: number }
  const w = obj.width ?? 0
  const h = obj.height ?? 1
  const d = obj.depthOrArrayLayers ?? 1
  return {
    width: Number.isFinite(w) && w > 0 ? w : 0,
    height: Number.isFinite(h) && h > 0 ? h : 1,
    depth: Number.isFinite(d) && d > 0 ? d : 1,
  }
}

function writeTextureBytes(
  data: BufferSourceLike | null | undefined,
  dataLayout: GpuImageDataLayoutLike,
  size: GpuExtent3DLike,
): number {
  if (!data || typeof data.byteLength !== 'number' || !Number.isFinite(data.byteLength)) return 0
  const offset =
    typeof dataLayout?.offset === 'number' &&
    Number.isFinite(dataLayout.offset) &&
    dataLayout.offset > 0
      ? dataLayout.offset
      : 0
  const available = Math.max(0, data.byteLength - offset)
  if (available === 0) return 0
  const bytesPerRow = dataLayout?.bytesPerRow
  if (typeof bytesPerRow === 'number' && Number.isFinite(bytesPerRow) && bytesPerRow > 0) {
    const { height, depth } = extentDimensions(size)
    // Compressed block uploads pass rowsPerImage in blocks while size.height is in texels.
    const rows =
      typeof dataLayout?.rowsPerImage === 'number' &&
      Number.isFinite(dataLayout.rowsPerImage) &&
      dataLayout.rowsPerImage > 0
        ? dataLayout.rowsPerImage
        : height
    if (rows > 0 && depth > 0) return Math.min(available, bytesPerRow * rows * depth)
  }
  return available
}

function textureFormatBytesPerTexel(format: string | undefined): number {
  if (!format) return 4
  if (format.startsWith('r8')) return 1
  if (format.startsWith('rg8') || format.startsWith('r16')) return 2
  if (format.startsWith('rgba16') || format.startsWith('rg32')) return 8
  if (format.startsWith('rgba32')) return 16
  return 4
}

function externalImageCopyBytes(
  destination: { texture?: { format?: string } } | null | undefined,
  copySize: GpuExtent3DLike,
): number {
  const { width, height, depth } = extentDimensions(copySize)
  if (width <= 0 || height <= 0 || depth <= 0) return 0
  return width * height * depth * textureFormatBytesPerTexel(destination?.texture?.format)
}

function resolveGpuDevice(target: GpuWorkTarget | null | undefined): GpuWorkDeviceLike | null {
  if (!target || typeof target !== 'object') return null
  if ('backend' in target) {
    const device = target.backend?.device
    return device && typeof device === 'object' ? device : null
  }
  return target as GpuWorkDeviceLike
}

/**
 * Wraps the WebGPU device and queue methods on `target` (a renderer or GPUDevice) to count
 * pipeline builds, buffer creations, and buffer/texture upload bytes. Idempotent per device
 * and queue; returns false and wraps nothing when no WebGPU device is present.
 * Callers must gate this on `PERF_OVERLAY_ENABLED` so non-`?perf` sessions pay nothing.
 */
export function installGpuWorkCounters(
  target: GpuWorkTarget | null | undefined,
  registry?: GpuUploadRegistry,
): boolean {
  const device = resolveGpuDevice(target)
  if (!device) return false

  let installed = wrappedWorkDevices.has(device)
  if (!installed) {
    installGpuPipelineDiagnostics(device, target as UploadRenderer)
    let wrappedAny = false
    if (typeof device.createRenderPipeline === 'function') {
      const original = device.createRenderPipeline
      try {
        device.createRenderPipeline = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.renderPipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createRenderPipelineAsync === 'function') {
      const original = device.createRenderPipelineAsync
      try {
        device.createRenderPipelineAsync = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.renderPipelines += 1
          trackPipeline(result, 'render-pipeline', device)
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createComputePipeline === 'function') {
      const original = device.createComputePipeline
      try {
        device.createComputePipeline = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.computePipelines += 1
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createComputePipelineAsync === 'function') {
      const original = device.createComputePipelineAsync
      try {
        device.createComputePipelineAsync = function (this: unknown, ...args: [unknown]) {
          const result = original.apply(this, args)
          gpuWorkCounters.computePipelines += 1
          trackPipeline(result, 'compute-pipeline', device)
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (typeof device.createBuffer === 'function') {
      const original = device.createBuffer
      try {
        device.createBuffer = function (this: unknown, ...args: [GpuBufferDescriptorLike]) {
          const descriptor = args[0]
          const uploadBytes =
            descriptor?.mappedAtCreation === true &&
            typeof descriptor.size === 'number' &&
            Number.isFinite(descriptor.size) &&
            descriptor.size > 0
              ? descriptor.size
              : 0
          const result = original.apply(this, args)
          gpuWorkCounters.buffersCreated += 1
          if (uploadBytes > 0) {
            gpuWorkCounters.bytesUploaded += uploadBytes
            recordGpuUpload(
              uploadBytes,
              `mapped buffer / ${gpuResourceLabel(descriptor, 'unnamed')}`,
            )
          }
          return result
        }
        wrappedAny = true
      } catch {}
    }
    if (wrappedAny) {
      wrappedWorkDevices.add(device)
      installed = true
    }
  }

  const queue = device.queue
  if (queue && typeof queue === 'object') {
    if (wrappedWorkQueues.has(queue)) {
      installed = true
    } else {
      let wrappedAny = false
      if (typeof queue.writeBuffer === 'function') {
        const original = queue.writeBuffer
        try {
          queue.writeBuffer = function (
            this: unknown,
            ...args: [unknown, number, BufferSourceLike, number?, number?]
          ) {
            const bytes = writeBufferBytes(args[2], args[3], args[4])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(bytes, `buffer / ${gpuResourceLabel(args[0], 'unnamed')}`)
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (typeof queue.writeTexture === 'function') {
        const original = queue.writeTexture
        try {
          queue.writeTexture = function (
            this: unknown,
            ...args: [unknown, BufferSourceLike, GpuImageDataLayoutLike, GpuExtent3DLike]
          ) {
            const bytes = writeTextureBytes(args[1], args[2], args[3])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(
                bytes,
                `texture / ${gpuResourceLabel((args[0] as { texture?: unknown })?.texture, 'unnamed')}`,
              )
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (typeof queue.copyExternalImageToTexture === 'function') {
        const original = queue.copyExternalImageToTexture
        try {
          queue.copyExternalImageToTexture = function (
            this: unknown,
            ...args: [
              unknown,
              { texture?: { format?: string } } | null | undefined,
              GpuExtent3DLike,
            ]
          ) {
            const bytes = externalImageCopyBytes(args[1], args[2])
            const result = original.apply(this, args)
            if (bytes > 0) {
              gpuWorkCounters.bytesUploaded += bytes
              recordGpuUpload(
                bytes,
                `external texture / ${gpuResourceLabel(args[1]?.texture, 'unnamed')}`,
              )
            }
            return result
          }
          wrappedAny = true
        } catch {}
      }
      if (wrappedAny) {
        wrappedWorkQueues.add(queue)
        installed = true
      }
    }
  }

  if (installed) {
    if (target && 'backend' in target) installGpuUploadSources(target, classifyGpuPass, registry)
    gpuWorkActive = true
  }
  return installed
}

const pipelineJobs = new WeakMap<object, Set<ReturnType<typeof pendingPerfWork>>>()
function trackPipeline(result: unknown, source: string, device: object): void {
  if (!PERF_OVERLAY_ENABLED || !result || typeof (result as Promise<unknown>).then !== 'function')
    return
  const pending = pendingPerfWork(source)
  let jobs = pipelineJobs.get(device)
  if (!jobs) {
    jobs = new Set()
    pipelineJobs.set(device, jobs)
  }
  jobs.add(pending)
  pending.set(true)
  const finish = () => {
    pending.set(false)
    jobs.delete(pending)
  }
  void Promise.resolve(result).then(finish, finish)
}
