// Separate WebGPU compute timestamp query tracking for `?perf`.
// Mirrors `gpu-pass-timing.ts` (which tracks `timestampQueryPool.render`) by instrumenting
// `renderer.inspector.beginCompute` and `backend.timestampQueryPool.compute`, attributing
// compute passes (`bake`, `inject`, `prefilter`, `trace`, `gi`, `other`) per frame and
// merging overlapping GPU intervals without bloating `gpu-pass-timing.ts`.

import { mergeTimestampIntervalsMs, type TimestampInterval } from './gpu-pass-timing'

export const GPU_COMPUTE_PASSES = ['bake', 'inject', 'prefilter', 'trace', 'gi', 'other'] as const
export type GpuComputePass = (typeof GPU_COMPUTE_PASSES)[number]
export type GpuComputePassTimes = Record<GpuComputePass, number>

let activeComputeLabel: GpuComputePass | null = null

/** Attributes compute dispatches encoded until the matching {@link leaveGpuComputePass}. */
export function enterGpuComputePass(pass: GpuComputePass): GpuComputePass | null {
  const previous = activeComputeLabel
  activeComputeLabel = pass
  return previous
}

export function leaveGpuComputePass(previous: GpuComputePass | null): void {
  activeComputeLabel = previous
}

function zeroComputePasses(): GpuComputePassTimes {
  return { bake: 0, inject: 0, prefilter: 0, trace: 0, gi: 0, other: 0 }
}

function classifyByName(raw: string): GpuComputePass | null {
  const s = raw.toLowerCase()
  if (s.includes('prefilter') || s.includes('mip') || s.includes('blur') || s.includes('filter'))
    return 'prefilter'
  if (s.includes('bake') || s.includes('sdf-build') || s.includes('voxel')) return 'bake'
  if (s.includes('inject') || s.includes('radiance')) return 'inject'
  if (s.includes('trace') || s.includes('cone') || s.includes('march')) return 'trace'
  if (s.includes('gi') || s.includes('sh') || s.includes('probe')) return 'gi'
  return null
}

/** Classifies a Three.js compute group (`Node | Node[]`) into a compute pass bucket. */
export function classifyGpuComputePass(computeNodes: unknown): GpuComputePass {
  if (activeComputeLabel) return activeComputeLabel
  const list = Array.isArray(computeNodes) ? computeNodes : [computeNodes]
  for (const item of list) {
    if (!item || typeof item !== 'object') continue
    const node = item as {
      name?: string
      userData?: { gpuPassLabel?: string }
      computeNode?: { name?: string }
    }
    const explicit = node.userData?.gpuPassLabel
    if (explicit && (GPU_COMPUTE_PASSES as readonly string[]).includes(explicit)) {
      return explicit as GpuComputePass
    }
    for (const candidate of [explicit, node.name, node.computeNode?.name]) {
      if (typeof candidate === 'string' && candidate.length > 0) {
        const matched = classifyByName(candidate)
        if (matched) return matched
      }
    }
  }
  return 'other'
}

type ComputeTimestampPool = {
  timestamps?: Map<string, number>
  queryOffsets?: Map<string, unknown>
  intervals?: Map<string, TimestampInterval>
  currentQueryIndex?: number
  resultBuffer?: {
    getMappedRange?: (offset?: number, size?: number) => ArrayBuffer
  }
  _resolveQueries?: (() => Promise<number>) & { __pascalComputeIntervalWrapped?: boolean }
}

export type ComputeTimedRenderer = {
  info?: { frame?: number; render?: { frame?: number } }
  inspector?: {
    beginCompute?(uid: string, computeNodes: unknown): unknown
  }
  backend?: {
    trackTimestamp?: boolean
    timestampQueryPool?: { compute?: ComputeTimestampPool }
  }
}

export type GpuComputeFrameSample = {
  id: number
  renderFrameId: number
  submittedAt: number
  resolvedAt: number
  passes: GpuComputePassTimes
  spans?: GpuComputePassTimes
  sumMs: number
  spanMs?: number
  passCount: number
  standalone: boolean
}

type ComputeFrameTiming = {
  id: number
  renderFrameId: number
  submittedAt: number
  standalone: boolean
  expected: Set<string>
  values: Map<string, number>
  intervals: Map<string, TimestampInterval>
}

type ComputeTimer = {
  passes: Map<string, GpuComputePass>
  intervals: Map<string, TimestampInterval>
  restorePool?: () => void
  current?: ComputeFrameTiming
  frames: Map<number, ComputeFrameTiming>
  uidFrames: Map<string, ComputeFrameTiming>
  sampleIds: Set<number>
  totals: GpuComputePassTimes & { dispatches: number; totalMs: number }
  restore?: () => void
}

const MAX_PENDING_COMPUTE = 4096
let computeFrameSequence = 0
const computeTimers = new WeakMap<object, ComputeTimer>()
const computeFrames: GpuComputeFrameSample[] = []

function dropComputeFrame(timer: ComputeTimer, frame: ComputeFrameTiming): void {
  for (const uid of frame.expected) {
    if (timer.uidFrames.get(uid) !== frame) continue
    timer.uidFrames.delete(uid)
    timer.passes.delete(uid)
  }
  timer.frames.delete(frame.id)
  if (timer.current === frame) timer.current = undefined
}

function readComputeInterval(
  timer: ComputeTimer,
  pool: ComputeTimestampPool | undefined,
  uid: string,
): TimestampInterval | undefined {
  return timer.intervals.get(uid) ?? pool?.intervals?.get(uid)
}

function attachComputeIntervalCapture(timer: ComputeTimer, renderer: ComputeTimedRenderer): void {
  const pool = renderer.backend?.timestampQueryPool?.compute
  if (
    !pool ||
    typeof pool._resolveQueries !== 'function' ||
    pool._resolveQueries.__pascalComputeIntervalWrapped
  )
    return
  const originalResolve = pool._resolveQueries
  const wrappedResolve: NonNullable<ComputeTimestampPool['_resolveQueries']> = async function (
    this: ComputeTimestampPool,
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
  wrappedResolve.__pascalComputeIntervalWrapped = true
  pool._resolveQueries = wrappedResolve
  const prevRestore = timer.restorePool
  timer.restorePool = () => {
    prevRestore?.()
    if (pool._resolveQueries === wrappedResolve) {
      pool._resolveQueries = originalResolve
    }
  }
}

/**
 * Installs compute timestamp tracking on `renderer`. Idempotent; returns false when
 * the backend does not track timestamps or exposes no `inspector.beginCompute`.
 */
export function installGpuComputeTiming(renderer: ComputeTimedRenderer): boolean {
  const existing = computeTimers.get(renderer)
  if (existing) {
    attachComputeIntervalCapture(existing, renderer)
    return true
  }
  const inspector = renderer.inspector
  if (renderer.backend?.trackTimestamp !== true || typeof inspector?.beginCompute !== 'function')
    return false
  const timer: ComputeTimer = {
    passes: new Map(),
    intervals: new Map(),
    frames: new Map(),
    uidFrames: new Map(),
    sampleIds: new Set(),
    totals: { ...zeroComputePasses(), dispatches: 0, totalMs: 0 },
  }
  computeTimers.set(renderer, timer)
  attachComputeIntervalCapture(timer, renderer)

  const originalBeginCompute = inspector.beginCompute
  const beginCompute = originalBeginCompute.bind(inspector)
  timer.restore = () => {
    timer.restorePool?.()
    inspector.beginCompute = originalBeginCompute
  }

  inspector.beginCompute = (uid, computeNodes) => {
    attachComputeIntervalCapture(timer, renderer)
    if (typeof uid === 'string') {
      if (timer.passes.size >= MAX_PENDING_COMPUTE) {
        for (const frame of [...timer.frames.values()]) {
          if (frame !== timer.current) dropComputeFrame(timer, frame)
        }
        for (const key of timer.passes.keys()) {
          if (!timer.uidFrames.has(key)) timer.passes.delete(key)
        }
      }
      const previous = timer.uidFrames.get(uid)
      if (previous && previous !== timer.current) dropComputeFrame(timer, previous)
      timer.passes.set(uid, classifyGpuComputePass(computeNodes))
      let targetFrame = timer.current
      if (!targetFrame) {
        // Off-frame compute (e.g., async GI probe tick) still gets a standalone sample.
        targetFrame = {
          id: ++computeFrameSequence,
          renderFrameId: renderer.info?.frame ?? renderer.info?.render?.frame ?? 0,
          submittedAt: performance.now(),
          standalone: true,
          expected: new Set(),
          values: new Map(),
          intervals: new Map(),
        }
        timer.frames.set(targetFrame.id, targetFrame)
      }
      targetFrame.expected.add(uid)
      timer.uidFrames.set(uid, targetFrame)
    }
    return beginCompute(uid, computeNodes)
  }
  return true
}

export function beginGpuComputeFrame(renderer: ComputeTimedRenderer, submittedAt: number): void {
  if (!installGpuComputeTiming(renderer)) return
  const timer = computeTimers.get(renderer)!
  const frame: ComputeFrameTiming = {
    id: ++computeFrameSequence,
    renderFrameId: renderer.info?.frame ?? renderer.info?.render?.frame ?? 0,
    submittedAt,
    standalone: false,
    expected: new Set(),
    values: new Map(),
    intervals: new Map(),
  }
  timer.current = frame
  timer.frames.set(frame.id, frame)
  if (timer.frames.size > 256) {
    const oldest = timer.frames.values().next().value!
    dropComputeFrame(timer, oldest)
  }
}

export function endGpuComputeFrame(renderer: ComputeTimedRenderer, submittedAt?: number): void {
  const timer = computeTimers.get(renderer)
  if (!timer?.current) return
  const frame = timer.current
  if (submittedAt !== undefined) frame.submittedAt = submittedAt
  timer.current = undefined
  if (frame.expected.size === 0) {
    // Frame encoded zero compute dispatches: remove empty tracker without dropping stats.
    timer.frames.delete(frame.id)
  }
}

export function collectGpuComputeSamples(renderer: ComputeTimedRenderer): void {
  const timer = computeTimers.get(renderer)
  if (!timer) return
  attachComputeIntervalCapture(timer, renderer)
  const pool = renderer.backend?.timestampQueryPool?.compute
  const timestamps = pool?.timestamps
  if (!(timestamps instanceof Map)) return

  for (const [uid, ms] of timestamps) {
    const frame = timer.uidFrames.get(uid)
    if (frame && Number.isFinite(ms) && ms >= 0) {
      frame.values.set(uid, ms)
      const interval = readComputeInterval(timer, pool, uid)
      if (interval) frame.intervals.set(uid, interval)
    }
  }

  for (const frame of [...timer.frames.values()]) {
    if (!frame.expected.size || frame.values.size !== frame.expected.size) {
      const queued = pool?.queryOffsets
      if (
        queued &&
        frame !== timer.current &&
        [...frame.expected].some((uid) => !frame.values.has(uid) && !queued.has(uid))
      ) {
        dropComputeFrame(timer, frame)
      }
      continue
    }
    const passes = zeroComputePasses()
    const bucketIntervals: Record<GpuComputePass, TimestampInterval[]> = {
      bake: [],
      inject: [],
      prefilter: [],
      trace: [],
      gi: [],
      other: [],
    }
    const hasAllIntervals = frame.intervals.size > 0 && frame.intervals.size === frame.values.size
    for (const [uid, ms] of frame.values) {
      const pass = timer.passes.get(uid) ?? 'other'
      passes[pass] += ms
      timer.totals[pass] += ms
      timer.totals.totalMs += ms
      timer.totals.dispatches += 1
      if (hasAllIntervals) {
        const interval = frame.intervals.get(uid)
        if (interval) bucketIntervals[pass].push(interval)
      }
      timer.uidFrames.delete(uid)
      timer.passes.delete(uid)
    }
    const spans = hasAllIntervals
      ? {
          bake: mergeTimestampIntervalsMs(bucketIntervals.bake),
          inject: mergeTimestampIntervalsMs(bucketIntervals.inject),
          prefilter: mergeTimestampIntervalsMs(bucketIntervals.prefilter),
          trace: mergeTimestampIntervalsMs(bucketIntervals.trace),
          gi: mergeTimestampIntervalsMs(bucketIntervals.gi),
          other: mergeTimestampIntervalsMs(bucketIntervals.other),
        }
      : undefined
    const spanMs = hasAllIntervals
      ? mergeTimestampIntervalsMs([...frame.intervals.values()])
      : undefined
    const sample: GpuComputeFrameSample = {
      id: frame.id,
      renderFrameId: frame.renderFrameId,
      submittedAt: frame.submittedAt,
      resolvedAt: performance.now(),
      passes,
      ...(spans ? { spans } : {}),
      sumMs: GPU_COMPUTE_PASSES.reduce((sum, key) => sum + passes[key], 0),
      ...(spanMs !== undefined ? { spanMs } : {}),
      passCount: frame.expected.size,
      standalone: frame.standalone,
    }
    timer.sampleIds.add(sample.id)
    if (timer.sampleIds.size > 4096) timer.sampleIds.delete(timer.sampleIds.values().next().value!)
    computeFrames.push(sample)
    if (computeFrames.length > 4096) computeFrames.shift()
    timer.frames.delete(frame.id)
  }
}

export function readGpuComputeFrameSamples(from = 0, to = Infinity): GpuComputeFrameSample[] {
  return computeFrames.filter((frame) => frame.submittedAt >= from && frame.submittedAt <= to)
}

export function readGpuComputeTotals(renderer?: ComputeTimedRenderer) {
  if (renderer) {
    const t = computeTimers.get(renderer)?.totals
    return t ? { ...t } : null
  }
  const agg = { ...zeroComputePasses(), dispatches: 0, totalMs: 0 }
  for (const f of computeFrames) {
    for (const k of GPU_COMPUTE_PASSES) agg[k] += f.passes[k]
    agg.totalMs += f.sumMs
    agg.dispatches += f.passCount
  }
  return agg
}

export function disposeGpuComputeTiming(renderer: object): void {
  const timer = computeTimers.get(renderer)
  if (timer) {
    for (const frame of [...timer.frames.values()]) dropComputeFrame(timer, frame)
    timer.restore?.()
    for (let i = computeFrames.length - 1; i >= 0; i--) {
      if (timer.sampleIds.has(computeFrames[i]!.id)) computeFrames.splice(i, 1)
    }
    timer.sampleIds.clear()
  }
  computeTimers.delete(renderer)
}
