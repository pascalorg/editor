import { holdViewerFrames } from './frame-demand'
import { PERF_OVERLAY_ENABLED } from './gpu-perf'

export type PendingWorkEvent = { source: string; pending: boolean; at: number }

/** Owner tokens prevent one producer from clearing another producer with the same name. */
export class PendingWorkRegistry {
  private owners = new Map<object, string>()
  private frameOwners = new Set<object>()
  private listeners = new Set<(event: PendingWorkEvent) => void>()
  revision = 0

  constructor(private now: () => number = () => performance.now()) {}

  begin(source: string, frames = true): () => void {
    const owner = {}
    this.owners.set(owner, source)
    if (frames) this.frameOwners.add(owner)
    this.emit(source, true)
    return () => {
      if (!this.owners.delete(owner)) return
      this.frameOwners.delete(owner)
      this.emit(source, this.sources().includes(source))
    }
  }

  get needsFrames(): boolean {
    return this.frameOwners.size > 0
  }

  get size(): number {
    return this.owners.size
  }

  sources(): string[] {
    return [...new Set(this.owners.values())]
  }

  subscribe(listener: (event: PendingWorkEvent) => void): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  private emit(source: string, pending: boolean): void {
    this.revision++
    const event = { source, pending, at: this.now() }
    for (const listener of this.listeners) listener(event)
  }
}

export const perfPendingWork = new PendingWorkRegistry()
if (PERF_OVERLAY_ENABLED) {
  let release: (() => void) | undefined
  let queued = false
  perfPendingWork.subscribe(() => {
    if (queued) return
    queued = true
    // Waking a resting engine may synchronously draw. Finish the producer's
    // registration before allowing that draw to read or clear its token.
    queueMicrotask(() => {
      queued = false
      if (perfPendingWork.needsFrames) release ??= holdViewerFrames('perf-pending')
      else {
        release?.()
        release = undefined
      }
    })
  })
}

/** Readiness work is tracked in production as well as in performance captures. */
export const scenePendingWork = new PendingWorkRegistry()

export function pendingSceneWork(source: string) {
  const perf = pendingPerfWork(source)
  let finish: (() => void) | undefined
  return {
    set(pending: boolean) {
      if (pending) finish ??= scenePendingWork.begin(source)
      else {
        finish?.()
        finish = undefined
      }
      perf.set(pending)
    },
  }
}

/** An idempotent pending flag owned by one mounted producer. No work outside ?perf. */
export function pendingPerfWork(source: string, { frames = true }: { frames?: boolean } = {}) {
  if (!PERF_OVERLAY_ENABLED) return idlePendingWork
  let finish: (() => void) | undefined
  return {
    set(pending: boolean) {
      if (!PERF_OVERLAY_ENABLED) return
      if (pending) finish ??= perfPendingWork.begin(source, frames)
      else {
        finish?.()
        finish = undefined
      }
    },
  }
}

const idlePendingWork = { set(_pending: boolean) {} }

const readers = new Set<() => void>()
export function registerPerfPendingReader(source: string, read: () => boolean): () => void {
  if (!PERF_OVERLAY_ENABLED) return () => {}
  const pending = pendingPerfWork(source)
  const refresh = () => pending.set(read())
  readers.add(refresh)
  refresh()
  return () => {
    readers.delete(refresh)
    pending.set(false)
  }
}
export function refreshPerfPendingWork(): void {
  if (PERF_OVERLAY_ENABLED) for (const read of readers) read()
}

export type PerfPresentedFrame = {
  submittedAt: number
  at: number
  revision: number
  presentation: 'gpu-complete-next-raf' | 'two-raf-fallback'
}
const frameListeners = new Set<(frame: PerfPresentedFrame) => void>()
export function subscribePerfPresentedFrames(listener: (frame: PerfPresentedFrame) => void) {
  frameListeners.add(listener)
  return () => {
    frameListeners.delete(listener)
  }
}

/** GPU completion + the next browser animation frame is a presentation opportunity,
 * not proof of monitor scanout. A late fence from an older frame cannot settle a new edit. */
export function observePerfFrameSubmission(
  submittedAt: number,
  completed: Promise<unknown> | undefined,
): void {
  if (!PERF_OVERLAY_ENABLED || !frameListeners.size) return
  refreshPerfPendingWork()
  const revision = perfPendingWork.revision
  const present = () => {
    refreshPerfPendingWork()
    const frame: PerfPresentedFrame = {
      submittedAt,
      at: performance.now(),
      revision,
      presentation: completed ? 'gpu-complete-next-raf' : 'two-raf-fallback',
    }
    for (const listener of frameListeners) listener(frame)
  }
  if (typeof requestAnimationFrame !== 'function') return
  if (completed)
    void completed.then(
      () => requestAnimationFrame(present),
      () => {},
    )
  else requestAnimationFrame(() => requestAnimationFrame(present))
}
