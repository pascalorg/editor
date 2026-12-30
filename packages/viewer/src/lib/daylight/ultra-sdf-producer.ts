import type { Object3D } from 'three'
import type { SdfWorkerRequest, SdfWorkerResponse } from './ultra-sdf.worker'
import { extractRawBoxes, type NodesRecord, type RawBoxBatch } from './ultra-sdf-extract'
import { foliageIds } from './ultra-sdf-foliage'
import {
  buildSdfSpatialIndex,
  hydrateRawBoxes,
  type SdfBox,
  type SdfSpatialIndex,
} from './ultra-sdf-scene'

export type SdfSceneSnapshot = Readonly<{
  revision: number
  boxes: readonly SdfBox[]
  spatialIndex: SdfSpatialIndex
  rawStripCount: number
  extractMs: number
}>

export type SdfProducerOptions = {
  /** Called on the main thread when a newer immutable snapshot has been published. */
  onSnapshot?: (snapshot: SdfSceneSnapshot) => void
  /** Override Worker construction for unit tests. */
  createWorker?: () => Worker | null
  /** Test-only opt-in microtask fallback when Worker is absent in headless Bun unit tests. */
  allowTestFallback?: boolean
}

const MAX_WORKER_RETRIES = 2

function defaultCreateWorker(): Worker | null {
  if (typeof Worker === 'undefined') return null
  try {
    return new Worker(new URL('./ultra-sdf.worker.js', import.meta.url), { type: 'module' })
  } catch {
    return null
  }
}

/**
 * Asynchronous, coalescing producer for immutable SDF geometry snapshots (Astra P0 #1 hardened).
 *
 * - Runs `usageShapes()` + strip merging strictly off the main thread in `ultra-sdf.worker.ts`.
 * - Never falls back to synchronous main-thread extraction in production (`ready` stays 0 on
 *   first-load failure, or preserves the previous valid snapshot on edit failure).
 * - Coalesces bursts of hydration/edit revisions (at most 1 job in-flight + 1 latest pending slot).
 * - Validates active dispatch identity before mutating state and never publishes superseded revisions.
 */
export class AsyncSdfProducer {
  private worker: Worker | null = null
  private workerRetries = 0
  private workerFailures = 0
  private disposed = false
  private dispatchSeq = 0
  private activeDispatchId: number | null = null
  private inFlightRevision: number | null = null
  private latestRequestedRevision = -1
  private pending: { revision: number; nodes: NodesRecord; scene?: Object3D } | null = null
  private activeScene: Object3D | undefined
  private activeNodes: NodesRecord | undefined
  private snapshot: SdfSceneSnapshot | null = null
  private readonly onSnapshot?: (snapshot: SdfSceneSnapshot) => void
  private readonly createWorkerFn: () => Worker | null
  private readonly allowTestFallback: boolean

  constructor(options: SdfProducerOptions = {}) {
    this.onSnapshot = options.onSnapshot
    this.createWorkerFn = options.createWorker ?? defaultCreateWorker
    this.allowTestFallback = options.allowTestFallback === true
  }

  getSnapshot(): SdfSceneSnapshot | null {
    return this.snapshot
  }

  getWorkerFailures(): number {
    return this.workerFailures
  }

  isBuilding(): boolean {
    return this.inFlightRevision !== null || this.pending !== null
  }

  /** Invalidate cached snapshot on project switch so prior-project SDF never leaks across projects. */
  invalidateProject(): void {
    this.snapshot = null
    this.pending = null
    this.latestRequestedRevision = -1
    this.activeDispatchId = null
    this.inFlightRevision = null
    this.activeNodes = undefined
    this.activeScene = undefined
  }

  /**
   * Request an async build for `revision`. Always returns immediately without blocking
   * the main thread. Calling again with the same revision is a no-op.
   */
  request(revision: number, nodes: NodesRecord, scene?: Object3D): void {
    if (this.disposed) return
    if (revision === this.latestRequestedRevision) return
    this.latestRequestedRevision = revision

    if (this.inFlightRevision !== null) {
      this.pending = { revision, nodes, scene }
      return
    }
    this.dispatch(revision, nodes, scene)
  }

  private ensureWorker(): Worker | null {
    if (this.worker) return this.worker
    if (this.workerRetries > MAX_WORKER_RETRIES) return null
    const w = this.createWorkerFn()
    if (!w) {
      this.workerFailures++
      this.workerRetries++
      return null
    }
    w.addEventListener('message', this.handleMessage)
    w.addEventListener('error', this.handleError)
    this.worker = w
    return w
  }

  private dispatch(revision: number, nodes: NodesRecord, scene?: Object3D): void {
    if (this.disposed) return
    const dispatchId = ++this.dispatchSeq
    this.activeDispatchId = dispatchId
    this.inFlightRevision = revision
    this.activeNodes = nodes
    this.activeScene = scene

    const foliage = foliageIds(nodes)
    const worker = this.ensureWorker()
    if (worker) {
      try {
        const req: SdfWorkerRequest = { kind: 'ultra-sdf-extract', revision, nodes, foliage }
        worker.postMessage(req)
        return
      } catch {
        this.workerFailures++
        this.workerRetries++
        this.teardownWorker()
      }
    }

    if (this.allowTestFallback) {
      queueMicrotask(() => {
        if (this.disposed || this.activeDispatchId !== dispatchId) return
        const t0 = performance.now()
        let batch: RawBoxBatch | null = null
        try {
          batch = extractRawBoxes(nodes, foliage)
        } catch {
          batch = null
        }
        this.complete(dispatchId, revision, batch, performance.now() - t0)
      })
      return
    }

    // Production fail-safe: never stall the main thread; preserve last valid snapshot and allow retry.
    this.activeDispatchId = null
    this.inFlightRevision = null
    this.activeNodes = undefined
    this.activeScene = undefined
    if (this.latestRequestedRevision === revision) this.latestRequestedRevision = -1
  }

  private readonly handleMessage = (event: MessageEvent<SdfWorkerResponse>) => {
    const msg = event.data
    if (!msg || msg.kind !== 'ultra-sdf-extract-result') return
    if (this.activeDispatchId === null || msg.revision !== this.inFlightRevision) return
    this.complete(this.activeDispatchId, msg.revision, msg.batch, msg.extractMs)
  }

  private readonly handleError = () => {
    this.workerFailures++
    this.workerRetries++
    const failedRev = this.inFlightRevision
    this.teardownWorker()
    this.activeDispatchId = null
    this.inFlightRevision = null
    this.activeNodes = undefined
    this.activeScene = undefined
    if (failedRev !== null && this.latestRequestedRevision === failedRev) {
      this.latestRequestedRevision = -1
    }
    if (!this.disposed && this.pending) {
      const queued = this.pending
      this.pending = null
      this.dispatch(queued.revision, queued.nodes, queued.scene)
    }
  }

  private complete(
    dispatchId: number,
    revision: number,
    batch: RawBoxBatch | null,
    extractMs: number,
  ): void {
    if (
      this.disposed ||
      this.activeDispatchId !== dispatchId ||
      this.inFlightRevision !== revision
    ) {
      return
    }
    const nodes = this.activeNodes
    const scene = this.activeScene
    this.activeDispatchId = null
    this.inFlightRevision = null
    this.activeNodes = undefined
    this.activeScene = undefined

    const superseded = this.pending !== null && this.pending.revision > revision
    if (batch && nodes && !superseded) {
      this.workerRetries = 0
      const { boxes, rawStripCount } = hydrateRawBoxes(batch, nodes, scene)
      const frozenBoxes = Object.freeze(boxes)
      const next: SdfSceneSnapshot = Object.freeze({
        revision,
        boxes: frozenBoxes,
        spatialIndex: buildSdfSpatialIndex(frozenBoxes),
        rawStripCount,
        extractMs,
      })
      this.snapshot = next
      this.onSnapshot?.(next)
    } else if (!batch && this.latestRequestedRevision === revision) {
      // Allow bounded retry after a null/failed build.
      this.latestRequestedRevision = -1
    }

    if (this.pending) {
      const queued = this.pending
      this.pending = null
      this.dispatch(queued.revision, queued.nodes, queued.scene)
    }
  }

  private teardownWorker(): void {
    if (!this.worker) return
    this.worker.removeEventListener('message', this.handleMessage)
    this.worker.removeEventListener('error', this.handleError)
    this.worker.terminate()
    this.worker = null
  }

  dispose(): void {
    if (this.disposed) return
    this.disposed = true
    this.pending = null
    this.activeDispatchId = null
    this.inFlightRevision = null
    this.activeNodes = undefined
    this.activeScene = undefined
    this.snapshot = null
    this.teardownWorker()
  }
}
