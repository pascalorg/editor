import type { BufferGeometry, Mesh } from 'three'
import { prepareBatchUpload } from '../lib/batch-upload-state'
import {
  type FrameWorkBudget as Budget,
  type RunSlice,
  type SceneEpoch,
  sameEpoch,
  type ViewRequest,
  type WorkPriority,
} from './stream-contracts'

const MIB = 1024 * 1024
const MAX_SLICES = 256
const PROMOTION_FRAMES = 8
const INITIAL_FRAME_MS = 100
const INITIAL_BYTES = 32 * MIB
const DRAW_RESERVE_MS = 4
const STALLED_BUILD_MS = 8000
const MAX_BUILD_DEFER_MS = 8000
const MAX_DEFERRED_BYTES = 512 * MIB

type HydrationSource = () => {
  hydrationToken: object | null
  dirtyNodes?: { readonly size: number }
}

type BatchAge = { since: number; priority: WorkPriority; distanceSq: number }
type Batch = { key: string; distanceSq: number; priority: WorkPriority }

function promoted(priority: WorkPriority, age: number) {
  return Math.max(0, priority - Math.floor(age / PROMOTION_FRAMES))
}

type Work = {
  sequence: number
  epoch: SceneEpoch
  priority: WorkPriority
  predictedCost: number
  bytes: number
  frame: number
  runSlice: RunSlice
  cancel(): void
}

/** One ledger per engine. No timers or task continuations can replenish it. */
export class FrameWorkBudget implements Budget {
  private readonly queues = [new Set<Work>(), new Set<Work>(), new Set<Work>()] as const
  private sequence = 0
  private readonly waiting = new Map<string, BatchAge | undefined>()
  private readonly batchAges = new Map<string, Map<string, BatchAge>>()
  private readonly scheduled = new WeakMap<Mesh, BufferGeometry>()
  private batchSlices = 0
  private turn?: string
  private view?: ViewRequest
  private frame = 0
  private bytes = 0
  private byteLimit = 0
  private coldBuildDeadline = 0
  private buildDeadline = 0
  private skippedFrames = 0
  private skippedBytes = 0
  private skippedSince = 0
  private coldBacklog = false
  private hydration = false
  private initialRequested = false
  private phase: 'IDLE' | 'COLD_HYDRATING' | 'STEADY_RUNTIME' = 'IDLE'
  private readonly exitedTokens = new WeakSet<object>()
  private document?: HydrationSource
  private progress?: { pending: number; at: number }
  private token?: object | null
  private initial = false
  private stationary = false
  private interactive = false
  private tierStarts = 0
  pendingTiers = 0
  private started = false
  private closed = false
  deadline = 0

  constructor(
    private readonly now = () => performance.now(),
    private readonly wake = () => {},
  ) {}

  get pending() {
    return this.queues[0].size + this.queues[1].size + this.queues[2].size
  }
  get remainingMs() {
    return Math.max(0, this.deadline - this.now())
  }
  get canPrewarm() {
    return !!this.view && !this.view.moving && !this.view.capture && this.remainingMs > 0
  }
  get spentBytes() {
    return this.bytes
  }
  get remainingBytes() {
    return Math.max(0, this.byteLimit - this.bytes)
  }
  get debtBytes() {
    return Math.max(0, this.bytes - this.byteLimit)
  }

  private get hydrationActive() {
    if (this.phase === 'STEADY_RUNTIME') return false
    if (this.document) {
      return (
        this.token != null &&
        !this.exitedTokens.has(this.token) &&
        this.document().hydrationToken === this.token
      )
    }
    return this.phase === 'COLD_HYDRATING' || (this.phase === 'IDLE' && this.hydration)
  }

  private exitColdHydration() {
    if (this.token) this.exitedTokens.add(this.token)
    this.phase = 'STEADY_RUNTIME'
    this.document = undefined
    this.token = undefined
    this.progress = undefined
    this.initial = false
    this.hydration = false
    this.initialRequested = false
    this.coldBacklog = false
    this.skippedFrames = this.skippedBytes = 0
  }

  get coldFrame() {
    return this.initial && this.hydrationActive
  }

  get requestedColdFrameMs() {
    return this.initialRequested && this.hydrationActive ? INITIAL_FRAME_MS : 0
  }

  get hasDirtyHydration(): boolean {
    return (
      this.document != null && this.hydrationActive && (this.document().dirtyNodes?.size ?? 0) > 0
    )
  }

  beginFrame(view: ViewRequest, interactive = false): this {
    if (this.closed) return this
    this.frame++
    const revoked = this.document != null && !this.hydrationActive
    if (revoked) this.exitColdHydration()
    const changed = !this.view || !sameEpoch(this.view.epoch, view.epoch)
    const sameDocumentEpoch =
      !this.view ||
      (this.view.epoch.epoch === view.epoch.epoch &&
        this.view.epoch.generation === view.epoch.generation)
    const dirtyHydrating = this.hasDirtyHydration
    this.view = view
    const start = this.now()
    this.deadline = Math.min(view.deadline, start + (view.moving ? 2 : 4))
    this.interactive = interactive
    this.stationary = !interactive && !view.moving && !view.capture && view.pass === 'beauty'
    const burstEligible =
      this.stationary || (!interactive && !view.capture && view.pass === 'beauty' && dirtyHydrating)
    if (changed) {
      if (this.phase === 'COLD_HYDRATING') {
        if (!(sameDocumentEpoch && dirtyHydrating)) this.exitColdHydration()
      } else {
        this.document = undefined
        this.token = undefined
        this.progress = undefined
        this.skippedFrames = this.skippedBytes = 0
      }
    }
    if (
      this.phase === 'COLD_HYDRATING' &&
      !this.stationary &&
      this.document &&
      this.document().dirtyNodes?.size === 0
    ) {
      this.exitColdHydration()
    }
    const cold =
      this.coldBacklog &&
      (!changed || (sameDocumentEpoch && dirtyHydrating)) &&
      burstEligible &&
      this.phase !== 'STEADY_RUNTIME' &&
      !revoked
    this.initial = cold && this.initialRequested && this.hydrationActive
    this.initialRequested = false
    this.tierStarts = this.pendingTiers = 0
    this.coldBuildDeadline = Math.min(view.deadline, start + INITIAL_FRAME_MS) - DRAW_RESERVE_MS
    this.buildDeadline = Math.min(this.coldBuildDeadline, start + 12)
    this.coldBacklog = false
    this.hydration = false
    this.batchSlices = 0
    this.started = false
    this.bytes = 0
    this.byteLimit = this.initial ? INITIAL_BYTES : (view.moving ? 2 : 8) * MIB
    if (!burstEligible) {
      this.progress = undefined
      this.skippedFrames = this.skippedBytes = 0
    }
    if (changed) {
      this.waiting.clear()
      this.batchAges.clear()
      for (const queue of this.queues)
        for (const job of queue) if (!sameEpoch(job.epoch, view.epoch)) job.cancel()
    }
    // A far producer can run earlier in the frame than a foreground one.
    // Compare their blocked heads before granting the next turn. Preserve
    // FIFO for aged peers and never leapfrog a non-spatial producer, while
    // still allowing aged batch heads to avoid permanent starvation.
    this.turn = undefined
    let best = Infinity
    let nearest = Infinity
    let sawFirstUnheaded = false
    for (const [owner, head] of this.waiting) {
      if (!head) {
        if (!sawFirstUnheaded) {
          this.turn ??= owner
          sawFirstUnheaded = true
        }
        continue
      }
      const age = this.frame - head.since
      if (sawFirstUnheaded && age < PROMOTION_FRAMES) continue
      const rank = promoted(head.priority, age)
      const distance = age >= PROMOTION_FRAMES ? -1 : head.distanceSq
      if (
        (!sawFirstUnheaded && (rank < best || (rank === best && distance < nearest))) ||
        (sawFirstUnheaded && rank === 0 && (!this.turn || distance < nearest))
      ) {
        best = rank
        nearest = distance
        this.turn = owner
      }
    }
    // Geometry reports a cold backlog only *after* the earlier producers run.
    // Reserve alternate frames for the oldest blocked structural producer.
    // Leave the intervening turns, including spatial promotion, in FIFO order.
    if (cold) {
      this.extendBuild()
      if (this.frame % 2 === 0) {
        for (const owner of this.waiting.keys()) {
          if (owner !== 'geometry' && owner !== 'compiler') continue
          this.turn = owner
          break
        }
      }
    }
    if (this.turn) this.waiting.delete(this.turn)
    return this
  }

  private extendBuild() {
    const until = this.initial ? this.coldBuildDeadline : this.buildDeadline
    this.deadline = Math.max(this.deadline, until)
  }

  private canBurstDirtyHydration(document?: HydrationSource): boolean {
    if (this.interactive || this.view?.capture || (this.view?.pass ?? 'beauty') !== 'beauty') {
      return false
    }
    if (document) {
      const { hydrationToken: token, dirtyNodes } = document()
      return !!token && !this.exitedTokens.has(token) && (dirtyNodes?.size ?? 0) > 0
    }
    return this.hasDirtyHydration
  }

  /** A producer with an active document hydration token may pool whole levels.
   * Keep bytes already charged and never revive an expired CPU slice. */
  borrowColdSlice(document?: HydrationSource) {
    if (this.closed || (!this.stationary && !this.canBurstDirtyHydration(document))) return false
    if (document) {
      const { hydrationToken: token, dirtyNodes } = document()
      if (!token || this.exitedTokens.has(token)) {
        if (this.document === document && this.phase === 'COLD_HYDRATING') this.exitColdHydration()
        return false
      }
      // Another producer of the load that still has work left keeps the count for both.
      if (this.document === document || !this.hasDirtyHydration) {
        if (token !== this.token) {
          this.progress = undefined
          this.skippedFrames = this.skippedBytes = 0
        }
        if (!this.progress && dirtyNodes && dirtyNodes.size > 0)
          this.progress = { pending: dirtyNodes.size, at: this.now() }
        this.document = document
        this.token = token
      }
      this.phase = 'COLD_HYDRATING'
    } else {
      if (this.phase === 'STEADY_RUNTIME') return false
      this.phase = 'COLD_HYDRATING'
    }
    this.initial = true
    this.byteLimit = INITIAL_BYTES
    if (this.remainingMs > 0) this.extendBuild()
    return true
  }

  allowColdBuild(hydrating = false) {
    if (
      (!this.stationary && !this.canBurstDirtyHydration()) ||
      this.closed ||
      this.phase === 'STEADY_RUNTIME'
    )
      return
    this.coldBacklog = true
    if (hydrating) this.deferInitialPresentation()
    if (this.remainingMs > 0) this.extendBuild()
    this.initialRequested = this.initial
  }

  /** Additional admissions share a single limit across all mounted TierModels. */
  tryAdmitInitialTier() {
    if (!this.coldFrame || this.tierStarts >= (this.progress ? 96 : 32) || !this.remainingMs)
      return false
    this.tierStarts++
    return true
  }

  /** A pending first room snapshot can share the same stationary presentation
   * throttle without changing the construction deadline or producer priority. */
  deferInitialPresentation() {
    if ((this.stationary || this.canBurstDirtyHydration()) && this.phase !== 'STEADY_RUNTIME')
      this.hydration = true
  }

  get hydrating() {
    return this.hydration && this.hydrationActive
  }

  private building(now: number, dirty: number) {
    const progress = this.progress
    if (!progress || !this.initial || !this.coldBacklog) return false
    const pending = dirty + this.pendingTiers
    if (
      pending < progress.pending ||
      this.tierStarts ||
      this.bytes > 0 ||
      (this.batchSlices && this.bytes)
    )
      progress.at = now
    progress.pending = pending
    return now - progress.at < STALLED_BUILD_MS
  }

  /** Textures have already been submitted. Only undrawn geometry accumulates across frames. */
  deferHydrationDraw(now: number, uploaded: number, immediate: boolean) {
    if (this.document && !this.hydrationActive) {
      this.exitColdHydration()
      return false
    }
    if (
      immediate &&
      this.phase === 'COLD_HYDRATING' &&
      this.document &&
      this.document().dirtyNodes?.size === 0
    ) {
      this.exitColdHydration()
      return false
    }
    const dirtyActive = this.hasDirtyHydration
    if (this.hydrating && !immediate) {
      const scene = this.document?.()
      const active = !!scene || this.initial
      if (!this.skippedFrames) this.skippedSince = now
      this.skippedBytes += Math.max(0, this.bytes - uploaded)
      const elapsed = now - this.skippedSince
      const building = active && this.building(now, scene?.dirtyNodes?.size ?? 0)
      const defer = building
        ? elapsed < MAX_BUILD_DEFER_MS && this.skippedBytes < MAX_DEFERRED_BYTES
        : this.skippedFrames < (active ? 30 : 15) &&
          elapsed < (active ? 700 : 350) &&
          this.skippedBytes < (active ? INITIAL_BYTES : 2 * MIB)
      if (defer) {
        this.skippedFrames++
        this.wake()
        return true
      }
    }
    this.skippedFrames = this.skippedBytes = 0
    if (!this.hydrating && !this.requestedColdFrameMs && !dirtyActive) this.progress = undefined
    return false
  }

  /** Rank only pending units. Keep the canonical order *inside* each unit, and
   * re-score against the live camera on every retry. A promoted tie goes to
   * the older request even when the foreground changes every frame. */
  orderBatches<T extends Batch>(owner: string, batches: T[]): T[] {
    const previous = this.batchAges.get(owner)
    const ages = new Map<string, BatchAge>()
    for (const { key, priority, distanceSq } of batches)
      ages.set(key, { since: previous?.get(key)?.since ?? this.frame, priority, distanceSq })
    this.batchAges.set(owner, ages)
    return batches.sort((a, b) => {
      const firstA = ages.get(a.key)!.since
      const firstB = ages.get(b.key)!.since
      return (
        promoted(a.priority, this.frame - firstA) - promoted(b.priority, this.frame - firstB) ||
        firstA - firstB ||
        a.distanceSq - b.distanceSq
      )
    })
  }

  private deferBatch(owner: string, key: string): false {
    this.waiting.set(owner, this.batchAges.get(owner)?.get(key))
    if (this.document && this.coldFrame) this.allowColdBuild(true)
    return false
  }

  /** O(1) preflight check before sorting candidates into spatial waves. */
  isBatchTurnBlocked(owner: string): boolean {
    return (
      this.closed ||
      (this.turn !== undefined && this.turn !== owner) ||
      this.batchSlices >= (this.initial ? 64 : this.view?.moving ? 2 : 4) ||
      (this.started && (this.remainingMs === 0 || !this.remainingBytes)) ||
      (!this.started && this.turn !== owner && this.remainingMs === 0)
    )
  }

  /** Registers an owner that skipped collection while blocked so it wins an upcoming turn. */
  deferBatchOwner(owner: string): void {
    if (!this.waiting.has(owner)) {
      this.waiting.set(owner, { since: this.frame, priority: 1, distanceSq: 0 })
    }
  }

  /** Skip costly candidate collection when a competing producer already
   * owns this turn. No time, bytes or slices are charged until admission. */
  canPrepareBatch(owner: string, key: string): boolean {
    if (this.closed) return false
    if (!this.started && this.turn === owner && this.view && this.remainingMs === 0)
      this.deadline = Math.min(this.view.deadline, this.now() + (this.view.moving ? 2 : 4))
    if (
      (this.turn && this.turn !== owner) ||
      this.batchSlices >= (this.initial ? 64 : this.view?.moving ? 2 : 4) ||
      (this.started && (this.remainingMs === 0 || !this.remainingBytes))
    )
      return this.deferBatch(owner, key)
    return true
  }

  /** The general ledger also carries texture prewarm and compiler work. Leave
   * room for those producers and bound even tiny joins on a coarse CPU clock. */
  tryStartBatch(owner: string, key: string, bytes: number): boolean {
    if (!this.canPrepareBatch(owner, key)) return false
    const limit = this.initial ? INITIAL_BYTES : this.view?.moving ? MIB : 1.5 * MIB
    if ((this.bytes > 0 && this.bytes + bytes > limit) || !this.tryStart(owner, 0, bytes))
      return this.deferBatch(owner, key)
    this.byteLimit = Math.min(this.byteLimit, limit)
    this.batchSlices++
    this.batchAges.get(owner)?.delete(key)
    return true
  }

  /** Three allocates buffers at the first draw. A culled level would otherwise
   * save up its admitted bytes until Walk turns to face the building. Submit
   * it once in its normal pass, without changing visibility or layer masks. */
  prepareBatchMesh(mesh: Mesh) {
    if (!mesh.frustumCulled || this.scheduled.get(mesh) === mesh.geometry) return
    this.scheduled.set(mesh, mesh.geometry)
    prepareBatchUpload(mesh)
  }

  tryStart(owner: string, predictedCost = 0, bytes = 0): boolean {
    if (this.closed) return false
    // If a late producer missed a full frame, reserve its next turn. No other
    // preparation has started, and the view's absolute deadline still wins.
    if (!this.started && this.turn === owner && this.view && this.remainingMs === 0)
      this.deadline = Math.min(this.view.deadline, this.now() + (this.view.moving ? 2 : 4))
    const left = this.remainingMs
    // An indivisible oversized upload may start only on a fresh byte ledger.
    if (
      (this.turn && this.turn !== owner) ||
      left <= 0 ||
      (this.bytes > 0 && !this.remainingBytes) ||
      (this.started && predictedCost > left) ||
      (this.bytes > 0 &&
        bytes > 0 &&
        this.bytes + bytes > (this.initial ? this.byteLimit : Math.min(this.byteLimit, 2 * MIB)))
    ) {
      this.waiting.set(owner, undefined)
      return false
    }
    this.turn = undefined
    this.waiting.delete(owner)
    this.started = true
    this.chargeBytes(bytes)
    return true
  }

  chargeBytes(bytes: number): void {
    this.bytes += Math.max(0, bytes)
  }

  enqueue(
    epoch: SceneEpoch,
    priority: WorkPriority,
    predictedCost: number,
    bytes: number,
    signal: AbortSignal,
    runSlice: RunSlice,
  ): () => void {
    if (signal.aborted || this.closed) return () => {}
    const cancel = () => {
      this.queues[priority].delete(job)
      signal.removeEventListener('abort', cancel)
    }
    const job = {
      sequence: ++this.sequence,
      epoch,
      priority,
      predictedCost,
      bytes,
      frame: this.frame,
      runSlice,
      cancel,
    }
    signal.addEventListener('abort', cancel, { once: true })
    this.queues[priority].add(job)
    this.wake()
    return cancel
  }

  private dispatch(job: Work): boolean {
    if (!sameEpoch(job.epoch, this.view!.epoch)) job.cancel()
    else {
      if (!this.tryStart('queued', job.predictedCost, job.bytes)) return false
      job.cancel()
      job.runSlice(this)
    }
    return true
  }

  /** Each priority is FIFO. Compare only the three heads, promoting older
   * work to avoid starvation. New submissions wait until the next drain. */
  drain(): void {
    if (!this.pending || !this.view) return
    // A one-shot handoff has no competing heads to rank. A slice may enqueue
    // its continuation, but must never consume it in the same drain.
    if (this.pending === 1) {
      for (const queue of this.queues) {
        if (!queue.size) continue
        if (!this.dispatch(queue.values().next().value!)) this.wake()
        return
      }
    }
    const through = this.sequence
    const iterators = this.queues.map((queue) => queue.values())
    const heads = iterators.map((iterator) => iterator.next().value)
    const rank = (job: Work) => promoted(job.priority, this.frame - job.frame)
    try {
      for (let slices = 0; slices < MAX_SLICES; slices++) {
        let job: Work | undefined
        for (const head of heads) {
          if (!head || head.sequence > through) continue
          if (
            !job ||
            rank(head) < rank(job) ||
            (rank(head) === rank(job) && head.sequence < job.sequence)
          )
            job = head
        }
        if (!job) break
        const priority = job.priority
        if (this.queues[priority].has(job) && !this.dispatch(job)) break
        heads[priority] = iterators[priority]!.next().value
      }
    } finally {
      if (this.pending) this.wake()
    }
  }

  dispose(): void {
    this.closed = true
    for (const queue of this.queues) for (const job of queue) job.cancel()
    this.waiting.clear()
    this.batchAges.clear()
  }
}

export function geometryBytes(geometry: BufferGeometry): number {
  let total = geometry.index?.array.byteLength ?? 0
  for (const attribute of Object.values(geometry.attributes)) total += attribute.array.byteLength
  return total
}
