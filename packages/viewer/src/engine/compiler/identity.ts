import type { CompilerSlot } from './types'

/** Semantic identity survives page replacement, sorting, selection and preview. */
export class CompilerIdentityTable {
  readonly slots = new Map<string, CompilerSlot>()
  readonly addresses = new Map<string, Set<string>>()
  readonly placements = new Map<string, Set<string>>()
  readonly nodes = new Map<string, Set<string>>()
  private readonly gpu = new Map<number, Map<number, string>>()

  set(key: string, slot: CompilerSlot): void {
    this.delete(key)
    this.slots.set(key, slot)
    const { address, nodeId } = slot.primitive
    for (const [map, id] of [
      [this.addresses, address],
      [this.nodes, nodeId],
      [this.placements, address.split('/')[0]!],
    ] as const) {
      let keys = map.get(id)
      if (!keys) {
        keys = new Set()
        map.set(id, keys)
      }
      keys.add(key)
    }
    let page = this.gpu.get(slot.pageId)
    if (!page) {
      page = new Map()
      this.gpu.set(slot.pageId, page)
    }
    page.set(slot.instanceId, key)
  }

  delete(key: string): void {
    const slot = this.slots.get(key)
    if (!slot) return
    this.slots.delete(key)
    for (const [map, id] of [
      [this.addresses, slot.primitive.address],
      [this.nodes, slot.primitive.nodeId],
      [this.placements, slot.primitive.address.split('/')[0]!],
    ] as const) {
      const keys = map.get(id)!
      keys.delete(key)
      if (!keys.size) map.delete(id)
    }
    const page = this.gpu.get(slot.pageId)!
    page.delete(slot.instanceId)
    if (!page.size) this.gpu.delete(slot.pageId)
  }

  fromGpu(pageId: number, instanceId: number): CompilerSlot | undefined {
    const key = this.gpu.get(pageId)?.get(instanceId)
    return key === undefined ? undefined : this.slots.get(key)
  }

  clear(): void {
    this.slots.clear()
    this.addresses.clear()
    this.nodes.clear()
    this.placements.clear()
    this.gpu.clear()
  }
}
