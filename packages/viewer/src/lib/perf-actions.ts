// Action-cost ledger for `?perf`.
//
// An "action" is one user edit gesture: a wall-endpoint drag, a door move, an
// undo, a level switch. The editor package brackets the gesture with
// `beginPerfAction` / `commitPerfAction`; every perf-tracks sample recorded in
// between (wall-csg, geometry, react-render, gpu-render, …) is attributed to
// it. The action is "settled" only when the scene has finished digesting the
// edit: geometry quiet, registered delayed work complete, then a GPU-complete
// submitted frame and a browser presentation opportunity (not scanout proof).
// The viewer settle system feeds geometry state per frame via
// `notifyPerfActionFrame`.
//
// Everything is a no-op without `?perf`.

import { useSyncExternalStore } from 'react'
import {
  diffGpuWorkCounters,
  GPU_PASS_TRACKS,
  GPU_PASSES,
  type GpuFrameSample,
  type GpuPassTimes,
  type GpuWorkCounters,
  readGpuFrameSamples,
  readGpuWorkCounters,
} from './gpu-pass-timing'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'
import { beginGpuUploadWindow, type GpuUploadBreakdown } from './gpu-upload-sources'
import { longestPerfLongTask } from './perf-long-tasks'
import { perfPendingWork, subscribePerfPresentedFrames } from './perf-pending-work'
import { resetTemporalTail, temporalTailRemaining } from './perf-temporal-tail'
import { subscribePerfSamples } from './perf-tracks'

export type PerfActionReceipt = {
  name: string
  /** Free-form context, e.g. the node id or kind. */
  detail: string
  /** begin → commit (the human gesture; 0 for instant actions like undo). */
  dragMs: number
  /** Legacy geometry settle: rebuilds + one GPU sample after quiet. */
  settleMs: number
  /** Legacy settle signal (geometry quiet + next GPU sample), relative to commit. */
  geometryReadyMs: number | null
  /** GPU-complete frame + next rAF, relative to commit; not monitor scanout. */
  visualSettleMs: number | null
  temporalTailFrames: number
  presentation: 'gpu-complete-next-raf' | 'two-raf-fallback'
  pendingSources: Array<{ source: string; endMs: number | null }>
  lastPendingSource: string | null
  /** Long Tasks API (>=50 ms), null when unsupported; 0 means none observed. */
  longestPostGeometryTaskMs: number | null
  startedAt: number
  committedAt: number
  /** begin → settled. */
  totalMs: number
  /** Frames observed between commit and settled. */
  settleFrames: number
  /** Per-track attribution over begin → settled, sorted by totalMs desc. */
  tracks: Array<{ name: string; totalMs: number; count: number }>
  /**
   * GPU milliseconds per render pass summed over begin → settled, and the frames they cover.
   * Absent when the device reported no per-pass timestamps.
   */
  gpuPasses?: { frames: number; totalMs: GpuPassTimes }
  gpuFrames?: GpuFrameSample[]
  /** GPU pipeline, buffer/texture upload and node-batch counters over begin → settled. */
  gpuWork?: GpuWorkCounters
  /** Top ten upload sources for this gesture; the tail is retained in otherBytes/otherCalls. */
  gpuUploads?: GpuUploadBreakdown
  outcome: 'settled' | 'interrupted' | 'timeout'
  endedAt: number
}

/** Structured suffix printed on `[perf]` console receipts so scripted runners can parse it. */
export function formatGpuWorkReceipt(work: GpuWorkCounters): string {
  return (
    `gpu: pipelines=${work.renderPipelines} compute=${work.computePipelines} ` +
    `buffers=${work.buffersCreated} upload=${work.bytesUploaded}B ` +
    `batchRel=${work.batchReleases} batchMerge=${work.batchMerges} batchRebuild=${work.batchRebuilds}`
  )
}

/** Per-pass GPU totals from track buckets; undefined when no pass was timed. */
export function gpuPassTotals(
  bucketOf: (track: string) => { totalMs: number; count: number } | undefined,
): { frames: number; totalMs: GpuPassTimes } | undefined {
  const scene = bucketOf(GPU_PASS_TRACKS.scene)
  if (!scene?.count) return undefined
  const totalMs = Object.fromEntries(
    GPU_PASSES.map((pass) => [pass, bucketOf(GPU_PASS_TRACKS[pass])?.totalMs ?? 0]),
  ) as GpuPassTimes
  return { frames: scene.count, totalMs }
}

type ActiveAction = {
  id: number
  name: string
  detail: string
  startedAt: number
  committedAt: number | null
  settleFrames: number
  /** Geometry state at the latest island frame, before the engine draws. */
  awaitingGpu: boolean
  geometryReadyAt: number | null
  quietAt: number | null
  pendingSources: Map<string, number | null>
  buckets: Map<string, { totalMs: number; count: number }>
  gpuWorkStart: GpuWorkCounters
  gpuUploads: ReturnType<typeof beginGpuUploadWindow>
  timeout?: ReturnType<typeof setTimeout>
  unsubscribe: () => void
}

const SETTLE_TIMEOUT_MS = 5000
// A gesture that begins and never commits (a hover preview, a drag whose
// pointerup never reached the caller) is never settle-checked, so without an
// absolute cap it would hold its sample subscription — and keep growing its
// buckets — for the rest of the session.
const UNCOMMITTED_TIMEOUT_MS = 60_000
const MAX_RECEIPTS = 5

let active: ActiveAction | null = null
let actionSeq = 0
// Whether this device has ever produced a real timestamp-query sample. Without
// `timestamp-query` support no 'gpu-render' sample can ever arrive, so settle
// falls back to the queue fence — see the sample listener below.
let gpuTimestampsSeen = false
let receipts: PerfActionReceipt[] = []
const listeners = new Set<() => void>()

function emitReceipts(): void {
  for (const listener of listeners) listener()
}

function finalize(
  outcome: PerfActionReceipt['outcome'],
  presentation: PerfActionReceipt['presentation'] = 'gpu-complete-next-raf',
): void {
  const action = active
  if (!action) return
  active = null
  action.unsubscribe()
  clearTimeout(action.timeout)
  const now = performance.now()
  const committedAt = action.committedAt ?? now
  const gpuWork = diffGpuWorkCounters(action.gpuWorkStart, readGpuWorkCounters())
  const receipt: PerfActionReceipt = {
    name: action.name,
    detail: action.detail,
    dragMs: committedAt - action.startedAt,
    settleMs:
      action.geometryReadyAt === null ? now - committedAt : action.geometryReadyAt - committedAt,
    geometryReadyMs: action.geometryReadyAt === null ? null : action.geometryReadyAt - committedAt,
    visualSettleMs: outcome === 'settled' ? now - committedAt : null,
    temporalTailFrames: temporalTailRemaining(),
    presentation,
    pendingSources: [...action.pendingSources].map(([source, end]) => ({
      source,
      endMs: end === null ? null : Math.max(0, end - committedAt),
    })),
    lastPendingSource:
      [...action.pendingSources].sort((a, b) => (b[1] ?? Infinity) - (a[1] ?? Infinity))[0]?.[0] ??
      null,
    longestPostGeometryTaskMs:
      action.geometryReadyAt === null ? null : longestPerfLongTask(action.geometryReadyAt, now),
    startedAt: action.startedAt,
    committedAt,
    totalMs: now - action.startedAt,
    settleFrames: action.settleFrames,
    tracks: [...action.buckets.entries()]
      .map(([name, b]) => ({ name, totalMs: b.totalMs, count: b.count }))
      .sort((a, b) => b.totalMs - a.totalMs),
    gpuWork,
    gpuFrames: readGpuFrameSamples(action.startedAt, now),
    gpuUploads: action.gpuUploads.finish(),
    outcome,
    endedAt: now,
  }
  const gpuPasses = gpuPassTotals((track) => action.buckets.get(track))
  if (gpuPasses) receipt.gpuPasses = gpuPasses
  receipts = [receipt, ...receipts].slice(0, MAX_RECEIPTS)
  emitReceipts()
  // One timeline entry per action so recordings show the full span with its
  // breakdown attached.
  try {
    performance.measure(`${action.name}${action.detail ? ` ${action.detail}` : ''}`, {
      start: action.startedAt,
      end: now,
      detail: {
        devtools: {
          dataType: 'track-entry',
          track: 'Actions',
          trackGroup: 'Pascal',
          color: outcome === 'settled' ? 'secondary' : 'error',
          properties: [
            ['outcome', outcome],
            ['drag ms', receipt.dragMs.toFixed(1)],
            ['settle ms', receipt.settleMs.toFixed(1)],
            [
              'gpu pipelines',
              `${gpuWork.renderPipelines} render / ${gpuWork.computePipelines} compute`,
            ],
            ['gpu upload', `${gpuWork.bytesUploaded}B (${gpuWork.buffersCreated} buf)`],
            [
              'node batch',
              `${gpuWork.batchReleases} rel / ${gpuWork.batchMerges} merge / ${gpuWork.batchRebuilds} rebuild`,
            ],
            ...receipt.tracks
              .slice(0, 6)
              .map((t): [string, string] => [t.name, `${t.totalMs.toFixed(1)}ms (${t.count}×)`]),
          ],
        },
      },
    })
  } catch {}
  const tracksText = receipt.tracks
    .slice(0, 6)
    .map((t) => `${t.name} ${t.totalMs.toFixed(1)}ms`)
    .join(', ')
  // eslint-disable-next-line no-console
  console.log(
    `[perf] ${action.name}${action.detail ? ` (${action.detail})` : ''}: ` +
      `${receipt.totalMs.toFixed(0)}ms total — drag ${receipt.dragMs.toFixed(0)}, ` +
      `settle ${receipt.settleMs.toFixed(0)} over ${receipt.settleFrames} frames [${outcome}]` +
      `${tracksText ? ` — ${tracksText}` : ''} — ${formatGpuWorkReceipt(gpuWork)}` +
      ` — uploads: ${JSON.stringify(receipt.gpuUploads)}` +
      ` — visual: ${JSON.stringify({
        geometryReadyMs: receipt.geometryReadyMs,
        visualSettleMs: receipt.visualSettleMs,
        pendingSources: receipt.pendingSources,
        lastPendingSource: receipt.lastPendingSource,
        longestPostGeometryTaskMs: receipt.longestPostGeometryTaskMs,
        presentation: receipt.presentation,
        temporalTailFrames: receipt.temporalTailFrames,
        startedAt: receipt.startedAt,
        committedAt: receipt.committedAt,
        endedAt: receipt.endedAt,
      })}`,
  )
}

/**
 * Start attributing samples to a named action. Interrupts any active one.
 * Returns an id the caller can compare against `getActivePerfActionId()` to
 * commit only the action it actually began.
 */
export function beginPerfAction(name: string, detail = ''): number | null {
  if (!PERF_OVERLAY_ENABLED) return null
  if (active) finalize('interrupted')
  const id = ++actionSeq
  const buckets = new Map<string, { totalMs: number; count: number }>()
  active = {
    id,
    name,
    detail,
    startedAt: performance.now(),
    committedAt: null,
    settleFrames: 0,
    awaitingGpu: false,
    geometryReadyAt: null,
    quietAt: null,
    pendingSources: new Map(perfPendingWork.sources().map((source) => [source, null])),
    buckets,
    gpuWorkStart: readGpuWorkCounters(),
    gpuUploads: beginGpuUploadWindow(),
    unsubscribe: subscribePerfSamples((track, ms) => {
      const bucket = buckets.get(track)
      if (bucket) {
        bucket.totalMs += ms
        bucket.count += 1
      } else {
        buckets.set(track, { totalMs: ms, count: 1 })
      }
      if (track === 'gpu-render') gpuTimestampsSeen = true
      // Keep the legacy geometry-ready signal for comparison. On
      // devices without timestamp-query no 'gpu-render' sample ever arrives —
      // the queue fence supplies that legacy signal instead.
      if (
        active?.awaitingGpu &&
        (track === 'gpu-render' || (!gpuTimestampsSeen && track === 'gpu-queue'))
      ) {
        active.geometryReadyAt ??= performance.now()
      }
    }),
  }
  const stopSamples = active.unsubscribe
  const stopWork = perfPendingWork.subscribe(({ source, pending, at }) => {
    if (active?.id !== id) return
    active.pendingSources.set(source, pending ? null : at)
    if (pending) active.quietAt = null
    else if (active.awaitingGpu && !perfPendingWork.sources().length) active.quietAt ??= at
  })
  const stopFrames = subscribePerfPresentedFrames((frame) => {
    if (active?.id !== id || active.quietAt === null) return
    if (
      frame.submittedAt < active.quietAt ||
      frame.revision !== perfPendingWork.revision ||
      perfPendingWork.sources().length
    )
      return
    active.geometryReadyAt ??= frame.at
    finalize('settled', frame.presentation)
  })
  active.unsubscribe = () => {
    stopSamples()
    stopWork()
    stopFrames()
  }
  return id
}

/** The gesture ended (pointer up / operation dispatched); settling begins. */
export function commitPerfAction(): void {
  if (!active || active.committedAt !== null) return
  resetTemporalTail()
  active.committedAt = performance.now()
  active.pendingSources = new Map(perfPendingWork.sources().map((source) => [source, null]))
  const id = active.id
  active.timeout = setTimeout(() => {
    if (active?.id === id) finalize('timeout')
  }, SETTLE_TIMEOUT_MS)
}

/** The gesture was aborted (Escape mid-drag); discard without a settle wait. */
export function cancelPerfAction(): void {
  if (!active) return
  finalize('interrupted')
}

/**
 * Forget an action that turned out to be nothing (a click on what was already
 * selected): unlike `cancelPerfAction` it leaves no receipt. Only drops the
 * action `id` names, so a caller cannot discard one it did not begin.
 */
export function discardPerfAction(id: number | null): void {
  if (!active || active.id !== id) return
  active.unsubscribe()
  clearTimeout(active.timeout)
  active.gpuUploads.cancel()
  active = null
}

/** Convenience for instant actions (undo, level switch): begin + commit. */
export function markPerfAction(name: string, detail = ''): void {
  beginPerfAction(name, detail)
  commitPerfAction()
}

/**
 * Whether an action is currently being attributed. Lets a generic call site
 * (the interaction scope) yield to a more specific one that began first.
 */
export function hasActivePerfAction(): boolean {
  return active !== null
}

/**
 * Like `hasActivePerfAction`, but false once the active action has committed.
 * A generic bracket yields to an UNCOMMITTED action (a gesture in flight) but
 * must be free to start a new receipt while the previous one is merely
 * settling — beginPerfAction then finalizes the settling one as interrupted.
 */
export function hasUncommittedPerfAction(): boolean {
  return active !== null && active.committedAt === null
}

/** Id of the action currently attributing samples, if any. */
export function getActivePerfActionId(): number | null {
  return active?.id ?? null
}

/**
 * Called once per frame by the viewer settle system with the current dirty
 * count and the wall system's deferred-neighbour backlog. Also the ledger's
 * heartbeat for uncommitted actions; committed actions also have a wall-clock timeout.
 */
export function notifyPerfActionFrame(dirtyCount: number, pendingRebuilds: number): void {
  const action = active
  if (!action) return
  const now = performance.now()
  if (action.committedAt === null) {
    if (now - action.startedAt > UNCOMMITTED_TIMEOUT_MS) finalize('interrupted')
    return
  }
  action.settleFrames += 1
  if (now - action.committedAt > SETTLE_TIMEOUT_MS) {
    finalize('timeout')
    return
  }
  const geometryQuiet = dirtyCount === 0 && pendingRebuilds === 0
  action.awaitingGpu = geometryQuiet
  if (!geometryQuiet || perfPendingWork.sources().length) action.quietAt = null
  else action.quietAt ??= now
}

// Module-level so the panel's twice-a-second re-render doesn't tear the
// subscription down and rebuild it; `receipts` is replaced, never mutated, so
// the snapshot is stable between finalizes.
function subscribeReceipts(listener: () => void): () => void {
  listeners.add(listener)
  return () => {
    listeners.delete(listener)
  }
}

function getReceipts(): PerfActionReceipt[] {
  return receipts
}

/** Snapshot of the most recent `?perf` gesture receipts (newest first). */
export function readPerfActionReceipts(): PerfActionReceipt[] {
  return receipts.map((receipt) => ({
    ...receipt,
    gpuFrames: readGpuFrameSamples(receipt.startedAt, receipt.endedAt),
  }))
}

export function usePerfActionReceipts(): PerfActionReceipt[] {
  return useSyncExternalStore(subscribeReceipts, getReceipts, getReceipts)
}
