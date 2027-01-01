import { afterNextViewerFrame, requestViewerFrame } from '../../lib/frame-demand'
import { isCameraMoving, isViewObserved } from '../view-motion'
import type { CompilerIdentityTable } from './identity'
import { reshaped } from './page-limits'
import {
  type HeldTiers,
  type StagedPages,
  selectRelease,
  TIER_FRAME_BYTES,
  uploadBytes,
} from './tier-release'
import type { CompilerPatch, CompilerPrimitive } from './types'

/** A view that never rests still sharpens this often. */
export const MAX_TIER_HOLD_MS = 2000

type Batch = Pick<CompilerPatch, 'remove' | 'upsert' | 'tierOnly'>

export type PublishOptions = [
  yieldUpload?: () => Promise<void>,
  canContinue?: () => boolean,
  initialBudget?: { readonly coldFrame: boolean; readonly remainingMs: number },
]

export function assertValidPatch({ upsert }: CompilerPatch): void {
  for (const { part, matrix } of upsert) {
    if (
      part.positions.length % 3 ||
      part.normals.length !== part.positions.length ||
      (part.uvs && part.uvs.length !== (part.positions.length / 3) * 2) ||
      (part.uvs2 && part.uvs2.length !== (part.positions.length / 3) * 2) ||
      (part.colors && part.colors.length !== part.positions.length) ||
      matrix.elements.some((value) => !Number.isFinite(value))
    )
      throw new Error('Invalid compiler primitive buffers or transform')
  }
}

/**
 * Holds visual tier swaps while the camera moves, because every publication costs the static scene
 * a new sync of its lists. Only CPU parts wait here, by node, so a newer patch replaces an older
 * one and nothing on the GPU needs a release. A hold ends over several frames, each uploading about
 * `TIER_FRAME_BYTES`. A publication of any other kind takes along what still fits its frame.
 */
export class TierHold {
  /** Whether something other than the moving view, such as a picture, needs every swap at once. */
  suspended = () => false
  private readonly held = new Map<string, readonly CompilerPrimitive[]>()
  /** Nodes whose hold ran out under a moving camera. */
  private readonly due = new Set<string>()
  private since = 0
  private watching = false
  private readonly applying = new Set<Promise<boolean>>()
  /** Callers of `flush` that wait for everything. */
  private urgent = 0
  /** Swaps that waited were already published for the coming frame. */
  private released = false
  /** Advances with every other publication, which a flush in progress must give way to. */
  private version = 0
  private flushing?: Promise<boolean>

  constructor(
    private readonly identity: CompilerIdentityTable,
    private readonly publish: (batch: Batch, canContinue: () => boolean) => Promise<boolean>,
    private readonly stage: (batch: Batch) => StagedPages,
  ) {}

  apply(
    patch: CompilerPatch,
    current: boolean,
    publish: (patch: CompilerPatch) => boolean,
  ): boolean {
    if (current && this.take(patch)) return true
    this.version++
    const folded = this.fold(patch, this.room(patch))
    const applied = publish(folded.patch)
    if (applied) this.release(folded.taken)
    return applied
  }

  async applyAsync(
    patch: CompilerPatch,
    current: boolean,
    publish: (patch: CompilerPatch) => Promise<boolean>,
  ): Promise<boolean> {
    if (current && this.take(patch)) return true
    this.version++
    const work = this.applyFolded(patch, publish)
    this.applying.add(work)
    try {
      return await work
    } finally {
      this.applying.delete(work)
    }
  }

  private async applyFolded(
    patch: CompilerPatch,
    publish: (patch: CompilerPatch) => Promise<boolean>,
  ): Promise<boolean> {
    // Two staged publications would release each other's unpublished cells and shapes.
    if (this.flushing) await this.flushing
    const folded = this.fold(patch, this.room(patch))
    const applied = await publish(folded.patch)
    if (applied) this.release(folded.taken)
    return applied
  }

  /** Publishes everything held, at once. */
  async flush(): Promise<void> {
    this.urgent++
    try {
      while (this.held.size) {
        if (this.applying.size) {
          await Promise.allSettled(this.applying)
          continue
        }
        const { version } = this
        if (
          !(await this.startPublish(this.held, Number.POSITIVE_INFINITY)) &&
          version === this.version
        )
          return
      }
    } finally {
      this.urgent--
    }
  }

  clear(): void {
    this.version++
    this.held.clear()
    this.due.clear()
  }

  private startPublish(candidates: HeldTiers, limit: number): Promise<boolean> {
    this.flushing ??= this.publishHeld(candidates, limit).finally(() => {
      this.flushing = undefined
    })
    return this.flushing
  }

  private async publishHeld(candidates: HeldTiers, limit: number): Promise<boolean> {
    const { version } = this
    const { patch, taken } = this.fold({ upsert: [], tierOnly: true }, limit, candidates)
    if (!patch.upsert.length) {
      this.release(taken)
      return true
    }
    try {
      const applied = await this.publish(patch, () => version === this.version)
      if (!applied) return false
    } catch (error) {
      // The drawn tier is still whole. Trying the same parts again would fail on every frame.
      this.release(taken)
      throw error
    }
    this.release(taken)
    requestViewerFrame('compiler-tiers')
    return true
  }

  private mustPublish(): boolean {
    return !isViewObserved() || !isCameraMoving() || this.suspended()
  }

  /** Keeps a swap for later. A node that appears or disappears never waits. */
  private take(patch: CompilerPatch): boolean {
    if (!patch.tierOnly || !patch.upsert.length || this.urgent) return false
    // At rest a swap only waits behind those that still drain, for its share of a frame.
    if (this.mustPublish() && (!this.held.size || !isViewObserved() || this.suspended()))
      return false
    const { nodes, slots } = this.identity
    const removed = new Set(patch.remove)
    const next = new Map<string, CompilerPrimitive[]>()
    for (const entry of patch.upsert) {
      const parts = next.get(entry.nodeId)
      if (parts) parts.push(entry)
      else next.set(entry.nodeId, [entry])
    }
    for (const id of next.keys()) {
      const keys = nodes.get(id)
      if (!keys?.size) return false
      for (const key of keys) if (!removed.has(key)) return false
    }
    for (const key of removed) {
      const slot = slots.get(key)
      if (slot && !next.has(slot.primitive.nodeId)) return false
    }
    assertValidPatch(patch)
    if (!this.held.size) this.since = performance.now()
    for (const [id, parts] of next) this.held.set(id, parts)
    this.watch()
    return true
  }

  /** What `patch` leaves of the coming frame for swaps that waited. */
  private room({ upsert }: Batch): number {
    if (this.urgent || this.suspended()) return Number.POSITIVE_INFINITY
    // A step under a hand pays for nothing else.
    if (this.released || upsert.some(reshaped)) return 0
    return TIER_FRAME_BYTES - uploadBytes(upsert)
  }

  /**
   * Adds the swaps of `candidates` that fit in `limit` bytes, against what is published now.
   * Swaps that `patch` replaces are taken without being drawn.
   */
  private fold<Patch extends Batch>(
    patch: Patch,
    limit: number,
    candidates: HeldTiers = this.held,
  ) {
    const taken = new Map<string, readonly CompilerPrimitive[]>()
    if (!this.held.size) return { patch, taken }
    const { nodes, slots } = this.identity
    const replaced = new Set(patch.upsert.map(({ nodeId }) => nodeId))
    for (const key of patch.remove ?? []) {
      const slot = slots.get(key)
      if (slot) replaced.add(slot.primitive.nodeId)
    }
    const waiting = new Map<string, readonly CompilerPrimitive[]>()
    for (const [id, parts] of this.held) {
      if (replaced.has(id) || !nodes.get(id)?.size) taken.set(id, parts)
      else if (candidates.has(id)) waiting.set(id, parts)
    }
    const swap = (ids: Iterable<string>) => {
      const remove: string[] = []
      const upsert: CompilerPrimitive[] = []
      for (const id of ids) {
        remove.push(...nodes.get(id)!)
        upsert.push(...waiting.get(id)!)
      }
      return { remove, upsert, tierOnly: true }
    }
    let chosen: Iterable<string> = []
    if (limit === Number.POSITIVE_INFINITY) chosen = waiting.keys()
    else if (limit > 0 && waiting.size)
      chosen = selectRelease(waiting, this.identity, this.stage(swap(waiting.keys())), limit)
    const { remove, upsert } = swap(chosen)
    for (const { nodeId } of upsert) taken.set(nodeId, waiting.get(nodeId)!)
    return {
      patch: {
        ...patch,
        remove: [...(patch.remove ?? []), ...remove],
        upsert: [...upsert, ...patch.upsert],
      },
      taken,
    }
  }

  private release(taken: HeldTiers): void {
    if (taken.size) this.released = true
    for (const [id, parts] of taken) {
      if (this.held.get(id) !== parts) continue
      this.held.delete(id)
      this.due.delete(id)
    }
  }

  private watch(): void {
    if (this.watching) return
    this.watching = true
    afterNextViewerFrame(() => {
      this.watching = false
      this.released = false
      if (!this.held.size) return
      this.drain().catch((error) => console.error('[viewer] A held tier swap failed', error))
      this.watch()
    }, 'compiler-tiers')
  }

  /** Publishes one frame's share of what no longer has to wait. */
  private async drain(): Promise<void> {
    if (this.suspended()) return this.flush()
    const now = performance.now()
    if (now - this.since >= MAX_TIER_HOLD_MS) {
      // What arrives while these drain starts a hold of its own.
      this.since = now
      for (const id of this.held.keys()) this.due.add(id)
    }
    const candidates = this.mustPublish() ? this.held : this.dueTiers()
    if (!candidates.size || this.flushing || this.applying.size) return
    await this.startPublish(candidates, TIER_FRAME_BYTES)
  }

  private dueTiers(): HeldTiers {
    return new Map([...this.held].filter(([id]) => this.due.has(id)))
  }
}
