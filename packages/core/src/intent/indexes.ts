import type { AnyNode } from '../schema/types'
import { intentDependencies } from './bindings'
import { DATUM_REGISTRY } from './datums'
import { VerticalLevelIndexes } from './vertical-levels'

/** Owned by a document; forks share untouched buckets across immutable graph boundaries. */
export class IntentIndexes {
  readonly followers: Map<string, ReadonlySet<string>>
  readonly datums: Map<string, ReadonlySet<string>>
  readonly bound: Set<string>
  readonly vertical: VerticalLevelIndexes
  private owned = new WeakSet<ReadonlySet<string>>()
  constructor(source?: IntentIndexes) {
    if (source) source.owned = new WeakSet()
    this.followers = new Map(source?.followers)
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
  node(before: AnyNode | undefined, after: AnyNode | undefined): void {
    this.vertical.node(before, after)
    const from = before ? intentDependencies(before) : []
    const to = after ? intentDependencies(after) : []
    if (from.length !== to.length || from.some((key, index) => key !== to[index])) {
      if (before) {
        for (const key of from) this.change(this.followers, key, before.id, false)
        this.bound.delete(before.id)
      }
      if (after && to.length) {
        for (const key of to) this.change(this.followers, key, after.id, true)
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
