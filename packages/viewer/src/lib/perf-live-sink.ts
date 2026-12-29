// Local perf log: with `?perf=1&perfLog=1` on a loopback host, every half-second HUD window and
// every freeze is posted to the app's `/api/dev/perf-telemetry`, which appends it to
// `scripts/perf/results/live-telemetry.ndjson`. Without `perfLog=1` no sink exists, so nothing
// is subscribed, scheduled or sent.

import type { Camera } from 'three'
import useViewer from '../store/use-viewer'
import { daylightRooms } from './daylight/rooms'
import { diffGpuDiagnostics } from './gpu-diagnostics-delta'
import { diffGpuWorkCounters, readGpuWorkCounters } from './gpu-pass-timing'
import { readGpuPipelineDiagnostics } from './gpu-pipeline-diagnostics'
import type { PerfStats } from './perf-panel-store'
import { type PerfCounterBucket, subscribePerfSamples } from './perf-tracks'

const ENDPOINT = '/api/dev/perf-telemetry'
const SPIKE_GAP_MS = 60
const SPIKE_QUEUE_MS = 80
/** Every frame of a stalled queue resolves late; one event per HUD window covers the stall. */
const QUEUE_SPIKE_INTERVAL_MS = 500
const FLUSH_MS = 1000
const FLUSH_EVENTS = 25
/** Browsers refuse `keepalive` and beacon bodies over 64 KiB. */
const KEEPALIVE_MAX_BYTES = 60_000
const MAX_TRACKS = 8
const MB = 1024 * 1024

type StaticSceneStats = {
  bakes: number
  levelRebakes: number
  steadyFrames: number
  lastBakeMs: number
  lastSyncMs: number
  lastSteadyRefusal: string | null
}

/** The part of `window` the sink uses. */
export type PerfLiveHost = {
  location?: { search: string; hostname: string; pathname: string }
  performance: { now(): number }
  document: {
    readonly visibilityState: string
    addEventListener(type: string, listener: () => void): void
    removeEventListener(type: string, listener: () => void): void
  }
  navigator: { sendBeacon?(url: string, body: Blob): boolean }
  devicePixelRatio: number
  innerWidth: number
  innerHeight: number
  addEventListener(type: string, listener: () => void): void
  removeEventListener(type: string, listener: () => void): void
  requestAnimationFrame(callback: (time: number) => void): number
  cancelAnimationFrame(id: number): void
  setTimeout(callback: () => void, ms: number): unknown
  clearTimeout(id: never): void
  fetch(url: string, init: RequestInit): Promise<unknown>
  __pascalStaticScene?: () => StaticSceneStats
}

type EventKind = 'session-start' | 'sample' | 'spike'
type SpikeCause = { trigger: 'gap' | 'queue'; gapMs?: number }

export type PerfLiveSink = {
  /** Records the HUD window that was just published. */
  sample(stats: PerfStats | null): void
  stop(): void
}

const round = (value: number | null | undefined, digits = 2): number | null => {
  if (value == null || !Number.isFinite(value)) return null
  return Number(value.toFixed(digits))
}

export function perfLiveLogEnabled(location: PerfLiveHost['location']): boolean {
  if (!location || new URLSearchParams(location.search).get('perfLog') !== '1') return false
  return ['localhost', '127.0.0.1', '::1', '[::1]'].includes(location.hostname)
}

/** Yaw 0 looks along -Z and grows to the left; pitch is positive looking up. */
function readPose(camera: Camera) {
  // Read, never update, the matrix: the log must not change the frame it describes.
  const e = camera.matrixWorld.elements
  const length = Math.hypot(e[8]!, e[9]!, e[10]!) || 1
  const degrees = 180 / Math.PI
  return {
    pos: [round(e[12], 3), round(e[13], 3), round(e[14], 3)],
    pitchDeg: round(Math.asin(Math.max(-1, Math.min(1, -e[9]! / length))) * degrees),
    yawDeg: round(Math.atan2(e[8]!, e[10]!) * degrees),
  }
}

/** A lower reading means the engine was recreated and its counter restarted from zero. */
const counterDelta = (before = 0, after = 0) => (after < before ? after : after - before)

/**
 * Starts the log, or returns null when the page did not ask for it.
 *
 * Timings on a `sample` are the HUD's for its half-second window. On a `spike` they cover only
 * what was recorded since the previous event, and are null when nothing was; `fps`, `drawCalls`
 * and the scene census still come from the last window. Deltas run from event to event. A gap in
 * `seq` means a batch was lost.
 */
export function startPerfLiveSink(
  readCamera: () => Camera,
  host: PerfLiveHost | undefined = typeof window === 'undefined'
    ? undefined
    : (window as unknown as PerfLiveHost),
  subscribeSamples: typeof subscribePerfSamples = subscribePerfSamples,
): PerfLiveSink | null {
  if (!host || !perfLiveLogEnabled(host.location)) return null

  const sessionId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const live = new Map<string, PerfCounterBucket>()
  let stats: PerfStats | null = null
  let gpuWork = readGpuWorkCounters()
  let gpuDiagnostics = readGpuPipelineDiagnostics()
  let staticScene = host.__pascalStaticScene?.()
  let seq = 0
  let events: object[] = []
  let timer: unknown = null
  let lastFrame: number | null = null
  let lastQueueSpike = Number.NEGATIVE_INFINITY

  const post = (batch: object[]) => {
    const body = JSON.stringify({ events: batch })
    host
      .fetch(ENDPOINT, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
        keepalive: body.length <= KEEPALIVE_MAX_BYTES,
      })
      .catch(() => {})
  }
  const beacon = (batch: object[]) => {
    const body = JSON.stringify({ events: batch })
    if (body.length > KEEPALIVE_MAX_BYTES && batch.length > 1) {
      const half = batch.length >> 1
      beacon(batch.slice(0, half))
      beacon(batch.slice(half))
    } else if (
      !host.navigator.sendBeacon?.(ENDPOINT, new Blob([body], { type: 'application/json' }))
    ) {
      post(batch)
    }
  }
  const flush = (send: (batch: object[]) => void) => {
    if (timer !== null) host.clearTimeout(timer as never)
    timer = null
    if (events.length === 0) return
    const batch = events
    events = []
    try {
      send(batch)
    } catch {
      // The log never disturbs the page it measures.
    }
  }

  const liveTiming = (track: string) => {
    const bucket = live.get(track)
    return bucket ? { ms: bucket.totalMs / bucket.count, max: bucket.maxMs } : null
  }
  const readTimings = (kind: EventKind) => {
    if (kind !== 'spike') {
      return {
        frame: stats && { ms: stats.frameMs, max: stats.frameMaxMs },
        encode: stats && { ms: stats.encodeMs, max: stats.encodeMaxMs },
        gpu: stats?.gpuTracked ? { ms: stats.gpuMs, max: stats.gpuMaxMs } : null,
        queue: stats && { ms: stats.queueMs, max: stats.queueMaxMs },
        tracks: stats?.tracks ?? [],
      }
    }
    return {
      frame: liveTiming('frame-cpu'),
      encode: liveTiming('render-encode'),
      gpu: liveTiming('gpu-render'),
      queue: liveTiming('gpu-queue'),
      tracks: [...live]
        .map(([name, bucket]) => ({ name, ...bucket }))
        .sort((a, b) => b.totalMs - a.totalMs),
    }
  }

  const buildEvent = (kind: EventKind, cause?: SpikeCause) => {
    const { frame, encode, gpu, queue, tracks } = readTimings(kind)
    const work = readGpuWorkCounters()
    const { bytesUploaded, ...workDelta } = diffGpuWorkCounters(gpuWork, work)
    gpuWork = work
    // Read on every event, so that a spike never carries what an earlier row already counted.
    const diagnostics = readGpuPipelineDiagnostics()
    const created = diffGpuDiagnostics(gpuDiagnostics, diagnostics)
    gpuDiagnostics = diagnostics
    const previousScene = staticScene
    staticScene = host.__pascalStaticScene?.()
    const viewer = useViewer.getState()
    const optimization = stats?.optimization
    return {
      seq: seq++,
      ts: new Date().toISOString(),
      tMs: round(host.performance.now(), 1),
      sessionId,
      kind,
      ...cause,
      url: `${host.location!.pathname}${host.location!.search}`.slice(0, 2048),
      mode: viewer.walkthroughMode ? viewer.walkthroughMovement : 'orbit',
      levelId: viewer.selection.levelId ?? null,
      camera: readPose(readCamera()),
      dpr: round(host.devicePixelRatio),
      viewport: [host.innerWidth, host.innerHeight],
      fps: round(stats?.fps),
      frameMs: round(frame?.ms),
      frameMaxMs: round(frame?.max),
      encodeMs: round(encode?.ms),
      encodeMaxMs: round(encode?.max),
      gpuMs: round(gpu?.ms),
      gpuMaxMs: round(gpu?.max),
      queueMs: round(queue?.ms),
      queueMaxMs: round(queue?.max),
      drawCalls: round(stats?.drawCalls),
      triangles: round(stats?.triangles, 0),
      dirty: round(stats?.dirty),
      heapMB: round(stats && stats.heapBytes / MB, 1),
      gpuMB: round(stats && stats.gpuBytes / MB, 1),
      meshes: round(stats?.meshes),
      lights: round(stats?.lights),
      gpuWorkDelta: { ...workDelta, bytesUploaded, uploadMB: round(bytesUploaded / MB, 3) },
      ...(kind === 'spike' && created && { gpuDiagnosticsDelta: created }),
      staticSceneDelta: staticScene
        ? {
            bakes: counterDelta(previousScene?.bakes, staticScene.bakes),
            levelRebakes: counterDelta(previousScene?.levelRebakes, staticScene.levelRebakes),
            steadyFrames: counterDelta(previousScene?.steadyFrames, staticScene.steadyFrames),
            lastBakeMs: round(staticScene.lastBakeMs),
            lastSyncMs: round(staticScene.lastSyncMs),
            lastSteadyRefusal: staticScene.lastSteadyRefusal,
          }
        : null,
      daylight: {
        rooms: daylightRooms.rooms.length,
        pmremPublished: optimization?.probes?.published ?? 0,
        giPublished: daylightRooms.gi.publishedRoomCount,
        probesPending: optimization?.probes?.pending ?? false,
        probesPaused: optimization?.probes?.paused ?? false,
        aoInvalidations: optimization?.aoInvalidations ?? 0,
      },
      tracks: tracks.slice(0, MAX_TRACKS).map((track) => ({
        name: track.name.slice(0, 120),
        ms: round(track.totalMs),
        maxMs: round(track.maxMs),
        count: track.count,
      })),
    }
  }
  const record = (kind: EventKind, cause?: SpikeCause) => {
    try {
      events.push(buildEvent(kind, cause))
    } catch {
      return
    } finally {
      live.clear()
    }
    if (events.length >= FLUSH_EVENTS) flush(post)
    else timer ??= host.setTimeout(() => flush(post), FLUSH_MS)
  }

  // Its own loop: the viewer's loop rests between changes, which would read as a freeze.
  let raf = 0
  const watchFrames = (time: number) => {
    raf = host.requestAnimationFrame(watchFrames)
    const gapMs = lastFrame === null ? 0 : time - lastFrame
    lastFrame = time
    if (gapMs > SPIKE_GAP_MS) record('spike', { trigger: 'gap', gapMs: round(gapMs, 1)! })
  }
  const stopSamples = subscribeSamples((track, ms) => {
    const bucket = live.get(track)
    if (bucket) {
      bucket.totalMs += ms
      bucket.count++
      bucket.maxMs = Math.max(bucket.maxMs, ms)
    } else live.set(track, { totalMs: ms, maxMs: ms, count: 1 })
    if (track !== 'gpu-queue' || ms <= SPIKE_QUEUE_MS) return
    const now = host.performance.now()
    if (now - lastQueueSpike < QUEUE_SPIKE_INTERVAL_MS) return
    lastQueueSpike = now
    record('spike', { trigger: 'queue' })
  })
  // A hidden tab gets no animation frames: the pause is not a freeze.
  const onVisibility = () => {
    lastFrame = null
    if (host.document.visibilityState === 'hidden') flush(beacon)
  }
  const onPageHide = () => flush(beacon)
  host.document.addEventListener('visibilitychange', onVisibility)
  host.addEventListener('pagehide', onPageHide)
  raf = host.requestAnimationFrame(watchFrames)
  record('session-start')

  return {
    sample(next) {
      stats = next
      record('sample')
    },
    stop() {
      host.cancelAnimationFrame(raf)
      stopSamples()
      host.document.removeEventListener('visibilitychange', onVisibility)
      host.removeEventListener('pagehide', onPageHide)
      flush(post)
    },
  }
}
