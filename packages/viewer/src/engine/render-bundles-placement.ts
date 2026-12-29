import type { Mesh } from 'three'
import { MIN_DRAWS } from '../lib/linked-visual'
import { Bucket, type Member } from './render-bundles-bucket'
import type { BundleCache } from './render-bundles-cache'
import type { Cell, Item } from './render-bundles-types'

// Bound the cost of combining neighbouring cells into one indivisible capture.
const MAX_MIXED_DRAWS = 128

/** Which bucket records each draw. A draw keeps its bucket for as long as it keeps its cell. */
export class BucketPlacement {
  readonly owners = new Map<string, Bucket>()
  readonly cells = new Map<string, Cell>()
  assignments = new WeakMap<Mesh, Member>()

  constructor(private readonly cache: BundleCache) {}

  reset() {
    this.assignments = new WeakMap()
    this.cells.clear()
    this.owners.clear()
  }

  private assign(owner: string, cell: Cell, item: Item) {
    let bucket = this.owners.get(owner)
    if (!bucket) {
      bucket = new Bucket(owner.slice(owner.indexOf(':') + 1))
      this.owners.set(owner, bucket)
    }
    const { object, material } = item
    const member = bucket.assign(item, cell)
    member.seen = this.cache.stamp
    member.index = -1
    bucket.complete = false
    member.check(
      object,
      this.cache.resources.get(object.geometry)!,
      this.cache.resources.get(material)!,
    )
    this.assignments.set(object, member)
  }

  assignNewMembers() {
    // Assign occupied cells before pooling neighbours so no small storey is stranded.
    let sparse: Map<string, { cell: Cell; item: Item }[]> | undefined
    // Reconstruct only cells with additions.
    for (const bucket of this.owners.values())
      for (const item of bucket.items) {
        const cell = bucket.members.get(item.object)!.cell
        if (cell.pending.length) cell.items.push(item)
      }
    for (const cell of this.cells.values()) {
      if (!cell.pending.length) continue
      for (const item of cell.pending) cell.items.push(item)
      cell.partition()
      if (
        cell.destination === cell.mixed &&
        cell.items.length === cell.pending.length &&
        (this.owners.get(cell.mixed)?.members.size ?? 0) + cell.pending.length > MAX_MIXED_DRAWS
      )
        cell.destination = cell.key
      for (const item of cell.pending) {
        const owner = cell.keys.get(item.object.geometry)
        if (owner || cell.remainder >= MIN_DRAWS) {
          this.assign(owner ?? cell.destination, cell, item)
          continue
        }
        const key = cell.sparseKey(item.source ?? item.object)
        sparse ??= new Map()
        let entries = sparse.get(key)
        if (!entries) {
          entries = []
          sparse.set(key, entries)
        }
        entries.push({ cell, item })
      }
      cell.pending.length = 0
    }
    if (!sparse) return
    for (const [key, entries] of sparse) {
      const small = (this.owners.get(key)?.members.size ?? 0) + entries.length < MIN_DRAWS
      for (const { cell, item } of entries) {
        // Never fold intersecting trim back into a repeated shape, or pool
        // separate physical storeys just because their elevation bands match.
        const mixed =
          small && cell.items.length < MIN_DRAWS ? this.owners.get(cell.mixed) : undefined
        const fits =
          mixed?.items.length &&
          mixed.items.length < MAX_MIXED_DRAWS &&
          mixed.items.length === mixed.members.size &&
          mixed.items.every((i) => cell.sparseKey(i.source ?? i.object) === key)
        this.assign(fits ? cell.mixed : key, cell, item)
      }
    }
  }
}
