import type { CompilerIdentityTable } from './identity'
import type { CompilerPrimitive } from './types'

/** Geometry one frame may upload for swaps that waited. */
export const TIER_FRAME_BYTES = 2 * 1024 ** 2

export type HeldTiers = ReadonlyMap<string, readonly CompilerPrimitive[]>
/** What each touched page would hold if every candidate were published. */
export type StagedPages = ReadonlyMap<number, ReadonlyMap<string, CompilerPrimitive>>

/** What parts take in a merged page, which adds an entity per vertex and an index where none is. */
export function uploadBytes(entries: Iterable<CompilerPrimitive>): number {
  let bytes = 0
  for (const { part } of entries) {
    const vertices = part.positions.length / 3
    bytes +=
      part.positions.byteLength +
      part.normals.byteLength +
      vertices * Float32Array.BYTES_PER_ELEMENT +
      (part.indices?.byteLength ?? vertices * Uint16Array.BYTES_PER_ELEMENT) +
      (part.colors?.byteLength ?? 0) +
      (part.uvs?.byteLength ?? 0) +
      (part.uvs2?.byteLength ?? 0)
  }
  return bytes
}

type Move = { page: Page; entry: CompilerPrimitive; by: 1 | -1 }

/** The content of a page once the chosen nodes have moved. */
class Page {
  bytes = 0
  /** Moves of chosen nodes. A page without any is not rebuilt. */
  moves = 0
  /** Nodes that move in or out, until they have been offered. */
  nodes = new Set<string>()
  private readonly uses = new Map<string, number>()

  get cost() {
    return this.moves ? this.bytes : 0
  }

  count(entry: CompilerPrimitive, by: number): void {
    // Repeated shapes share one copy of their geometry.
    const shape = entry.repeated ? entry.geometryHash : entry.key
    const before = this.uses.get(shape) ?? 0
    this.uses.set(shape, before + by)
    if (before > 0 !== before + by > 0) this.bytes += Math.sign(by) * uploadBytes([entry])
  }
}

/**
 * Chooses the held nodes to publish in one frame, the longest held first. Every page a node leaves
 * or enters is uploaded again whole, so the nodes that share those pages go with it. The first
 * node always goes, even when its pages alone exceed `limit`: publishing it splits the page it leaves.
 */
export function selectRelease(
  candidates: HeldTiers,
  { nodes, slots }: Pick<CompilerIdentityTable, 'nodes' | 'slots'>,
  staged: StagedPages,
  limit: number,
): string[] {
  const pages = new Map<number, Page>()
  const moves = new Map<string, Move[]>()
  const pageOf = (id: number) => {
    let page = pages.get(id)
    if (!page) {
      page = new Page()
      pages.set(id, page)
    }
    return page
  }
  const add = (id: number, entry: CompilerPrimitive, by: 1 | -1) => {
    const page = pageOf(id)
    if (by < 0) page.count(entry, 1)
    page.nodes.add(entry.nodeId)
    const list = moves.get(entry.nodeId)
    if (list) list.push({ page, entry, by })
    else moves.set(entry.nodeId, [{ page, entry, by }])
  }
  for (const [id, entries] of staged)
    for (const entry of entries.values()) {
      if (candidates.has(entry.nodeId)) add(id, entry, 1)
      else pageOf(id).count(entry, 1)
    }
  for (const id of candidates.keys())
    for (const key of nodes.get(id) ?? []) {
      const slot = slots.get(key)!
      add(slot.pageId, slot.primitive, -1)
    }

  let total = 0
  const move = (id: string, sign: 1 | -1) => {
    for (const { page, entry, by } of moves.get(id) ?? []) {
      total -= page.cost
      page.count(entry, by * sign)
      page.moves += sign
      total += page.cost
    }
  }
  const chosen: string[] = []
  const waiting = new Set(candidates.keys())
  const near: string[] = []
  while (waiting.size) {
    const id = near.pop() ?? waiting.values().next().value!
    if (!waiting.delete(id)) continue
    const before = total
    move(id, 1)
    if (chosen.length && total > limit && total > before) {
      move(id, -1)
      continue
    }
    chosen.push(id)
    for (const { page } of moves.get(id) ?? []) {
      near.push(...page.nodes)
      page.nodes.clear()
    }
  }
  return chosen
}
