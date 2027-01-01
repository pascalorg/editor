import {
  bucketKey,
  pageLimits,
  separate,
  sortedAlone,
  sortedBatch,
  splitLeftPage,
  wallOrOpening,
} from './page-limits'
import type { Page } from './page-mesh'
import type { CompilerPatch, CompilerPrimitive, CompilerSlot } from './types'

/** What each page a patch touches will hold. An empty one goes. */
export type PagePlan = Map<number, Map<string, CompilerPrimitive>>

/** What is published now, which planning only reads. */
type Published = {
  slots: ReadonlyMap<string, CompilerSlot>
  pages: ReadonlyMap<number, Page>
  buckets: ReadonlyMap<string, ReadonlySet<number>>
  /** Published parts that draw a shape. */
  users(geometryHash: string): number
  cellKey(entry: CompilerPrimitive): string
  nextPage(): number
}

/** `split` breaks up the pages that parts leave: see `splitLeftPage`. */
export function planPages(
  patch: CompilerPatch,
  { slots, pages, buckets, users, cellKey, nextPage }: Published,
  split = patch.tierOnly,
): PagePlan {
  const multiplicity = new Map<string, number>()
  for (const entry of patch.upsert)
    if (!separate(entry) && !sortedAlone(entry) && !sortedBatch(entry))
      multiplicity.set(entry.geometryHash, (multiplicity.get(entry.geometryHash) ?? 0) + 1)
  const entries = patch.upsert.map((entry) => {
    const previous = slots.get(entry.key)?.primitive
    const others =
      users(entry.geometryHash) - (previous?.geometryHash === entry.geometryHash ? 1 : 0)
    return {
      ...entry,
      // A wall or an opening may ask for slots. Once a cut changes, keep its moving faces off the
      // static wall page so further steps replace only the small batch. Anything else has slots
      // while its shape repeats.
      repeated:
        (wallOrOpening(entry) && entry.repeated) ||
        (!!entry.alternateMaterial &&
          !!previous &&
          (previous.repeated || previous.geometryHash !== entry.geometryHash)) ||
        (!sortedAlone(entry) && (multiplicity.get(entry.geometryHash) ?? 0) + others > 1),
    }
  })
  const changed: PagePlan = new Map()
  const occupancy = new Map<number, { hashes: Set<string>; vertices: number }>()
  const left = new Set<number>()
  const stagedBuckets = new Map<string, Set<number>>()
  const editPage = (id: number) => {
    let entries = changed.get(id)
    if (!entries) {
      entries = new Map(pages.get(id)?.entries)
      changed.set(id, entries)
    }
    return entries
  }
  const remove = (key: string) => {
    const slot = slots.get(key)
    if (slot) {
      editPage(slot.pageId).delete(key)
      occupancy.delete(slot.pageId)
      left.add(slot.pageId)
    }
  }
  for (const key of patch.remove ?? []) remove(key)
  let adjacentPage: number | undefined
  for (const entry of entries) {
    const old = slots.get(entry.key)
    const bucket = bucketKey(entry, cellKey(entry))
    if (old && pages.get(old.pageId)?.bucket === bucket) {
      editPage(old.pageId).set(entry.key, entry)
      occupancy.delete(old.pageId)
      adjacentPage = undefined
      continue
    }
    remove(entry.key)
    let candidates = stagedBuckets.get(bucket)
    if (!candidates) {
      candidates = new Set(buckets.get(bucket))
      stagedBuckets.set(bucket, candidates)
    }
    let target: number | undefined
    const limits = pageLimits(entry, patch.tierOnly)
    for (const id of candidates) {
      if (sortedAlone(entry) && (id !== adjacentPage || pages.has(id))) continue
      const entries = changed.get(id) ?? pages.get(id)!.entries
      if (entries.size >= limits.slots || separate(entry)) continue
      // Bound unique buffers as well as instance count. Repeats share one geometry allocation.
      let space = occupancy.get(id)
      if (!space) {
        const unique = new Map(
          [...entries.values()].map((e) => [e.geometryHash, e.part.positions.length / 3]),
        )
        space = {
          hashes: new Set(unique.keys()),
          vertices: [...unique.values()].reduce((a, b) => a + b, 0),
        }
        occupancy.set(id, space)
      }
      const additional =
        !sortedAlone(entry) && space.hashes.has(entry.geometryHash)
          ? 0
          : entry.part.positions.length / 3
      if (space.vertices + additional <= limits.vertices || (patch.tierOnly && !additional)) {
        space.hashes.add(entry.geometryHash)
        space.vertices += additional
        target = id
        break
      }
    }
    if (target === undefined) {
      target = nextPage()
      candidates.add(target)
      changed.set(target, new Map())
    }
    adjacentPage = target
    editPage(target).set(entry.key, entry)
  }
  if (split)
    for (const id of left) {
      const [kept, ...rest] = splitLeftPage(changed.get(id)!)
      if (kept) changed.set(id, kept)
      for (const entries of rest) changed.set(nextPage(), entries)
    }
  return changed
}

/** Where a part stands, and its own fields. */
const COMPARED_APART = new Set(['matrix', 'frame', 'cellAnchor', 'part'])

function sameFields(
  a: object,
  b: object,
  same: (field: string, x: unknown, y: unknown) => boolean,
) {
  const x = a as Record<string, unknown>
  const y = b as Record<string, unknown>
  for (const field of new Set([...Object.keys(a), ...Object.keys(b)]))
    if (x[field] !== y[field] && !same(field, x[field], y[field])) return false
  return true
}

/** Whether two parts draw and pick the same, but for where they stand. */
export function samePart(a: CompilerPrimitive, b: CompilerPrimitive): boolean {
  return (
    sameFields(a, b, (field) => COMPARED_APART.has(field)) &&
    // Equal hashes say it of the buffers.
    sameFields(a.part, b.part, (_, x, y) => ArrayBuffer.isView(x) && ArrayBuffer.isView(y)) &&
    a.matrix.determinant() < 0 === b.matrix.determinant() < 0
  )
}
