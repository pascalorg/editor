import type { AnyNode } from '../schema/types'
import { bindingEntries, intentDependencies, targetKey } from './bindings'
import { DATUM_REGISTRY } from './datums'
import { VerticalLevelIndexes } from './vertical-levels'

/** Owned by a document; forks share untouched buckets across immutable graph boundaries. */
export class IntentIndexes {
  private readonly followerIndex: Map<string, ReadonlySet<string>>
  private readonly parents: Map<string, string | null>
  private readonly surfaceTargets: Map<string, readonly string[]>
  private readonly ancestors: Map<string, readonly string[]>
  private readonly pending = new Set<string>()
  get followers(): Map<string, ReadonlySet<string>> {
    this.flushAncestors()
    return this.followerIndex
  }
  readonly datums: Map<string, ReadonlySet<string>>
  readonly bound: Set<string>
  readonly vertical: VerticalLevelIndexes
  private owned = new WeakSet<ReadonlySet<string>>()
  constructor(source?: IntentIndexes) {
    source?.flushAncestors()
    if (source) source.owned = new WeakSet()
    this.followerIndex = new Map(source?.followerIndex)
    this.parents = new Map(source?.parents)
    this.surfaceTargets = new Map(source?.surfaceTargets)
    this.ancestors = new Map(source?.ancestors)
    this.datums = new Map(source?.datums)
    this.bound = new Set(source?.bound)
    this.vertical = new VerticalLevelIndexes(source?.vertical)
  }
  private change(index: Map<string, ReadonlySet<string>>, key: string, id: string, add: boolean) {
    const existing = index.get(key)
    const bucket =
      existing && this.owned.has(existing) ? (existing as Set<string>) : new Set(existing)
    this.owned.add(bucket)
    if (add) bucket.add(id)
    else bucket.delete(id)
    if (bucket.size) index.set(key, bucket)
    else index.delete(key)
  }
  /** Reindex only bindings affected by changed ancestry, never a host's child tree. */
  private flushAncestors(): void {
    for (const id of this.pending) {
      for (const ancestor of this.ancestors.get(id) ?? [])
        this.change(this.followerIndex, targetKey(ancestor, 'ancestor'), id, false)
      const targets = this.surfaceTargets.get(id)
      const ancestors = new Set<string>()
      if (targets)
        for (const start of [this.parents.get(id), ...targets]) {
          let current = start
          const seen = new Set<string>()
          while (current && !seen.has(current)) {
            seen.add(current)
            ancestors.add(current)
            current = this.parents.get(current)
          }
        }
      for (const ancestor of ancestors)
        this.change(this.followerIndex, targetKey(ancestor, 'ancestor'), id, true)
      if (ancestors.size) this.ancestors.set(id, [...ancestors])
      else this.ancestors.delete(id)
    }
    this.pending.clear()
  }
  node(before: AnyNode | undefined, after: AnyNode | undefined): void {
    this.vertical.node(before, after)
    const id = (after ?? before)!.id
    if (!before || !after || before.parentId !== after.parentId) {
      for (const follower of this.followerIndex.get(targetKey(id, 'ancestor')) ?? [])
        this.pending.add(follower)
      for (const follower of this.followerIndex.get(targetKey(id, '*')) ?? [])
        this.pending.add(follower)
      if (after) this.parents.set(id, after.parentId)
      else this.parents.delete(id)
    }
    const targets = bindingEntries(after)
      .filter((entry) => entry.path === 'surfaceBinding')
      .map((entry) => entry.binding.target)
    const previousTargets = this.surfaceTargets.get(id) ?? []
    if (
      targets.length !== previousTargets.length ||
      targets.some((target, i) => target !== previousTargets[i]) ||
      before?.parentId !== after?.parentId
    ) {
      if (targets.length) this.surfaceTargets.set(id, targets)
      else this.surfaceTargets.delete(id)
      this.pending.add(id)
    }
    const from = before ? intentDependencies(before) : []
    const to = after ? intentDependencies(after) : []
    if (from.length !== to.length || from.some((key, index) => key !== to[index])) {
      if (before) {
        for (const key of from) this.change(this.followerIndex, key, before.id, false)
        this.bound.delete(before.id)
      }
      if (after && to.length) {
        for (const key of to) this.change(this.followerIndex, key, after.id, true)
        this.bound.add(after.id)
      }
    }
    if (before?.type !== after?.type)
      for (const [node, add] of [
        [before, false],
        [after, true],
      ] as const)
        if (
          node &&
          (DATUM_REGISTRY[node.type] ||
            ['building', 'slab', 'wall', 'site', 'zone', 'ceiling', 'separator', 'roof'].includes(
              node.type,
            ))
        )
          this.change(this.datums, node.type, node.id, add)
  }
}
