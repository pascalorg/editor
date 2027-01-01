import type { Revision } from '@pascal-app/core/document'
import type { AnyNode, AnyNodeId } from '@pascal-app/core/schema'
import { afterNextViewerFrame } from '../../lib/frame-demand'
import { isCameraMoving, isViewObserved } from '../view-motion'
import type { CompilerBuild } from './document-compiler'
import type { RenderCompiler } from './render-compiler'
import { MAX_TIER_HOLD_MS } from './tier-hold'

/** A hold ends over several frames: all of it in one would take that frame too long to encode. */
export const RELEASE_BATCH = 8

export type ReadyBuild = {
  rows: Set<number> | null
  revision: Revision
  built?: CompilerBuild
  error?: unknown
}

type Host = {
  compiler: RenderCompiler
  /** The node, when the compiler draws it or will. */
  owned(id: AnyNodeId): AnyNode | undefined
  isVisualTierOnly(ids: readonly AnyNodeId[]): boolean
  /** Whether a renderer draws the node until its first publication. */
  drawnBefore(node: AnyNode): boolean
  /** Hands released builds back to the next publication. */
  restore(builds: ReadonlyMap<AnyNodeId, ReadyBuild>): void
}

export function buildBytes(built?: CompilerBuild): number {
  let bytes = 0
  for (const { part } of built?.primitives ?? []) {
    bytes +=
      part.positions.byteLength +
      part.normals.byteLength +
      (part.indices?.byteLength ?? 0) +
      (part.colors?.byteLength ?? 0) +
      (part.uvs?.byteLength ?? 0) +
      (part.uvs2?.byteLength ?? 0)
  }
  return bytes
}

/**
 * Holds streamed assets that arrive or leave while the camera moves, as `TierHold` does for tier
 * swaps: each publication costs the static scene a new sync, and React another commit. What is on
 * screen stays meanwhile: the renderer the compiler takes the node over from, the published tier it
 * is about to lose, or nothing where it was too far away to be seen.
 *
 * What waits here is not pending work. That would turn dynamic resolution off, and hold back
 * other admissions, for as long as the view moves.
 */
export class PublishHold {
  private readonly held = new Map<AnyNodeId, ReadyBuild>()
  private since = 0
  private watching = false
  /** What is ready must publish: an edit or the end of a hold asked for it. */
  private due = false
  /** Edited nodes whose content has not been published since. */
  private readonly edited = new Set<AnyNodeId>()

  constructor(private readonly host: Host) {}

  has(id: AnyNodeId): boolean {
    return this.held.has(id)
  }

  /** Forgets a build that a newer one replaces. */
  delete(id: AnyNodeId): void {
    this.held.delete(id)
  }

  clear(): void {
    this.held.clear()
    this.edited.clear()
    this.due = false
  }

  /** Empties `ready` when all of it can wait. Otherwise some of what is held joins it. */
  take(ready: Map<AnyNodeId, ReadyBuild>): boolean {
    const ids = [...ready.keys()]
    const waits = !this.due && !this.mustPublish()
    if (waits && this.isTierSwap(ids, ready)) return false
    if (!waits || !ids.every((id) => this.canWait(id, ready.get(id)!))) {
      for (const [id, build] of this.draw(RELEASE_BATCH - ready.size)) ready.set(id, build)
      return false
    }
    if (!this.held.size) this.since = performance.now()
    for (const [id, build] of ready) this.held.set(id, build)
    ready.clear()
    this.watch()
    return true
  }

  /** Notes a publication of `builds`, after which `left` more are ready. */
  published(builds: ReadonlyMap<AnyNodeId, CompilerBuild>, left: number): void {
    // An asset still loading publishes nothing first. The edit is on screen once it draws.
    for (const [id, { primitives }] of builds) if (primitives.length) this.edited.delete(id)
    if (!left) this.due = false
  }

  /** Publishes all that is held, and whatever is ready next, without waiting. */
  release(edited: Iterable<AnyNodeId> = []): void {
    this.due = true
    for (const id of edited) {
      if (this.host.owned(id)) this.edited.add(id)
      else this.edited.delete(id)
    }
    this.restore(this.held.size)
  }

  private restore(count: number): void {
    if (!this.held.size) return
    this.due = true
    this.host.restore(this.draw(count))
  }

  /** Takes the builds held longest out of the hold. */
  private draw(count: number): Map<AnyNodeId, ReadyBuild> {
    const builds = new Map([...this.held].slice(0, Math.max(0, count)))
    for (const id of builds.keys()) this.held.delete(id)
    return builds
  }

  private mustPublish(): boolean {
    return (
      !isViewObserved() ||
      !isCameraMoving() ||
      // Captures. A full-detail lock settles the compiler instead, which ends the hold too.
      this.host.compiler.heldTiers.suspended()
    )
  }

  /** `TierHold` takes these, and keeps them out of the shadow maps. */
  private isTierSwap(ids: AnyNodeId[], ready: ReadonlyMap<AnyNodeId, ReadyBuild>): boolean {
    const { nodes } = this.host.compiler.identity
    return (
      ids.every((id) => nodes.has(id) && ready.get(id)!.built?.primitives.length) &&
      this.host.isVisualTierOnly(ids)
    )
  }

  private canWait(id: AnyNodeId, { rows, built }: ReadyBuild): boolean {
    if (rows || !built || this.edited.has(id)) return false
    if (this.host.compiler.identity.nodes.has(id)) return this.host.isVisualTierOnly([id])
    const node = this.host.owned(id)
    return !!node && this.host.drawnBefore(node)
  }

  private watch(): void {
    if (this.watching) return
    this.watching = true
    afterNextViewerFrame(() => {
      this.watching = false
      if (!this.held.size) return
      if (this.host.compiler.heldTiers.suspended()) return this.release()
      const over = this.mustPublish() || performance.now() - this.since >= MAX_TIER_HOLD_MS
      // One batch at a time: the frame budget can refuse the last one for a while.
      if (over && !this.due) this.restore(RELEASE_BATCH)
      if (this.held.size) this.watch()
    }, 'compiler-hold')
  }
}
