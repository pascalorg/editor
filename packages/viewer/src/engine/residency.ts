import {
  type Lease,
  type ReadyView,
  type ResidencyHandle,
  type ResidencyProducer,
  type SceneEpoch,
  type SupportBounds,
  sameEpoch,
  type ViewerMode,
  type ViewPose,
  type ViewRequest,
  type WorkPriority,
} from './stream-contracts'

const cancelled = () => new DOMException('Residency request cancelled', 'AbortError')

/** A pending release must settle waiters even when a producer never answers. */
export function createLease(generation: number, cleanup: () => void = () => {}) {
  const controller = new AbortController()
  let settled = false
  let resolve!: () => void
  let reject!: (error: unknown) => void
  const ready = new Promise<void>((yes, no) => {
    resolve = yes
    reject = no
  })
  // Some consumers poll isReady in their frame loop.
  void ready.catch(() => {})
  const release = () => {
    if (controller.signal.aborted) return
    controller.abort()
    if (!settled) reject(cancelled())
    cleanup()
  }
  return {
    generation,
    ready,
    signal: controller.signal,
    get isReady() {
      return settled && !controller.signal.aborted
    },
    resolve() {
      if (controller.signal.aborted) return
      settled = true
      resolve()
    },
    fail(error: unknown) {
      if (settled || controller.signal.aborted) return
      reject(error)
      release()
    },
    cancel: release,
    release,
  }
}

/** Per-engine pins. Only the document/device owner may advance the generation. */
export class Residency {
  private readonly producers = new Map<ResidencyProducer, Set<Lease>>()
  private readonly leases = new Set<Lease>()
  private handoff?: Lease
  private floorWindow?: { buildingId: string; floorElevationY: number; bandMeters: number }
  private floorPages?: Lease
  private lifetime = new AbortController()
  get signal() {
    return this.lifetime.signal
  }
  private disposed = false

  constructor(
    private current: SceneEpoch,
    private readonly timeoutMs = 30_000,
  ) {}

  get epoch() {
    return this.current
  }
  get stats() {
    let ready = 0
    for (const lease of this.leases) if (lease.isReady) ready++
    return {
      generation: this.current.generation,
      active: this.leases.size,
      ready,
      pending: this.leases.size - ready,
    }
  }

  /** A soft preference, separate from hard support and capture leases. */
  setActiveFloorWindow(buildingId: string, floorElevationY: number, bandMeters = 4) {
    if (this.disposed) return
    const previous = this.floorWindow
    if (
      previous?.buildingId === buildingId &&
      previous.floorElevationY === floorElevationY &&
      previous.bandMeters === bandMeters
    )
      return
    this.clearActiveFloorWindow()
    this.floorWindow = { buildingId, floorElevationY, bandMeters }
  }

  floorPriority(buildingId: string, elevationY: number, openAtrium = false): WorkPriority {
    const window = this.floorWindow
    if (!window || window.buildingId !== buildingId) return 1
    return openAtrium || Math.abs(elevationY - window.floorElevationY) <= window.bandMeters ? 0 : 2
  }

  /** Camera distances are world-space. The Walk floor window is in the
   * building's authored frame, independent of display/exploded transforms. */
  batchPriority(
    distanceSq: number,
    level?: { buildingId: string | null; baseY: number },
  ): WorkPriority {
    if (level?.buildingId && this.floorPriority(level.buildingId, level.baseY) === 0) return 0
    if (distanceSq <= 45 ** 2) return 0
    return distanceSq <= 60 ** 2 ? 1 : 2
  }

  /** Dropping the window releases only its own pages, including in-flight claims. */
  pinFloorPages(view: ViewRequest, handles: readonly ResidencyHandle[]): Lease | undefined {
    if (!this.floorWindow || !sameEpoch(view.epoch, this.current)) return
    this.floorPages?.release()
    this.floorPages = handles.length ? this.claimResidency(view, handles) : undefined
    return this.floorPages
  }

  clearActiveFloorWindow() {
    this.floorWindow = undefined
    this.floorPages?.release()
    this.floorPages = undefined
  }

  setEpoch(epoch: SceneEpoch): void {
    if (this.disposed || sameEpoch(epoch, this.current)) return
    const previous = this.lifetime
    const obsolete = [...this.leases]
    this.lifetime = new AbortController()
    this.current = epoch
    this.clearActiveFloorWindow()
    previous.abort()
    for (const lease of obsolete) lease.cancel()
  }

  register(producer: ResidencyProducer): () => void {
    const pins = new Set<Lease>()
    if (!this.disposed) this.producers.set(producer, pins)
    return () => {
      if (this.producers.get(producer) === pins) this.producers.delete(producer)
      for (const pin of pins) pin.cancel()
      pins.clear()
    }
  }

  private claim(
    epoch: SceneEpoch,
    acquire: (producer: ResidencyProducer, signal: AbortSignal) => Lease | undefined,
    signal?: AbortSignal,
    required = false,
  ): Lease {
    const children: Lease[] = []
    const owners: Set<Lease>[] = []
    let timeout: ReturnType<typeof setTimeout> | undefined
    const lease = createLease(epoch.generation, () => {
      clearTimeout(timeout)
      signal?.removeEventListener('abort', lease.cancel)
      this.leases.delete(lease)
      if (this.handoff === lease) this.handoff = undefined
      for (const owner of owners) owner.delete(lease)
      for (const child of children) child.release()
    })
    if (this.disposed || signal?.aborted || !sameEpoch(epoch, this.current)) {
      lease.cancel()
      return lease
    }
    this.leases.add(lease)
    signal?.addEventListener('abort', lease.cancel, { once: true })
    try {
      for (const [producer, pins] of this.producers) {
        const child = acquire(producer, lease.signal)
        if (!child) continue
        if (lease.signal.aborted) {
          child.release()
          return lease
        }
        pins.add(lease)
        owners.push(pins)
        children.push(child)
        if (child.generation !== epoch.generation || child.signal.aborted) throw cancelled()
        child.signal.addEventListener('abort', lease.cancel, { once: true, signal: lease.signal })
      }
      if (required && !children.length)
        throw new Error('No residency producer for the requested resource')
      if (children.every((child) => child.isReady)) lease.resolve()
      else {
        timeout = setTimeout(
          () => lease.fail(new Error('Residency producer timed out')),
          this.timeoutMs,
        )
        void Promise.all(children.map((child) => child.ready)).then(() => {
          clearTimeout(timeout)
          lease.resolve()
        }, lease.fail)
      }
    } catch (error) {
      lease.fail(error)
    }
    return lease
  }

  claimResidency(view: ViewRequest, handles: readonly ResidencyHandle[]): Lease {
    return this.claim(
      view.epoch,
      (producer) => producer.claimResidency?.(view, handles),
      undefined,
      handles.length > 0,
    )
  }

  acquireSupport(bounds: SupportBounds, epoch: SceneEpoch): Lease {
    return this.claim(
      epoch,
      (producer) => producer.acquireSupport?.(bounds, epoch),
      undefined,
      true,
    )
  }

  /** Warm the destination view without superseding an unrelated mode handoff. */
  prepareWalkDestination(pose: ViewPose): Lease {
    const epoch = this.current
    return this.claim(epoch, (producer, abort) =>
      producer.prepareMode?.('walk', pose, epoch, abort),
    )
  }

  async prepareMode(
    mode: ViewerMode,
    pose: ViewPose,
    epoch: SceneEpoch,
    signal: AbortSignal,
  ): Promise<ReadyView> {
    if (signal.aborted || !sameEpoch(epoch, this.current)) throw cancelled()
    this.handoff?.cancel()
    const lease = this.claim(
      epoch,
      (producer, abort) => producer.prepareMode?.(mode, pose, epoch, abort),
      signal,
    )
    this.handoff = lease
    await lease.ready
    if (lease.signal.aborted) throw cancelled()
    return Object.assign(lease, { mode, pose })
  }

  dispose(): void {
    this.disposed = true
    this.clearActiveFloorWindow()
    this.lifetime.abort()
    for (const lease of [...this.leases]) lease.cancel()
    this.producers.clear()
  }
}
