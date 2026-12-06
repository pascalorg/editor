import type { Collection, CollectionId } from '../schema/collections'
import type { AnyNode, AnyNodeId } from '../schema/types'

export function add<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  let bucket = index.get(key)
  if (!bucket) {
    bucket = new Set()
    index.set(key, bucket)
  }
  bucket.add(value)
}
export function remove<K, V>(index: Map<K, Set<V>>, key: K, value: V): void {
  const bucket = index.get(key)
  bucket?.delete(value)
  if (bucket?.size === 0) index.delete(key)
}
export class DocumentIndexes {
  elementReferenceWrites = 0
  readonly kind = new Map<string, Set<AnyNodeId>>()
  readonly parent = new Map<AnyNodeId | null, Set<AnyNodeId>>()
  readonly level = new Map<AnyNodeId | null, Set<AnyNodeId>>()
  readonly byType = new Map<AnyNodeId, Set<AnyNodeId>>()
  readonly byHost = new Map<AnyNodeId, Set<AnyNodeId>>()
  readonly byAssembly = new Map<AnyNodeId, Set<AnyNodeId>>()
  readonly bySupport = new Map<AnyNodeId, Set<AnyNodeId>>()
  readonly byContainer = new Map<AnyNodeId, Set<AnyNodeId>>()
  readonly collection = new Map<CollectionId, Set<AnyNodeId>>()
  readonly memberships = new Map<AnyNodeId, Set<CollectionId>>()
  private readonly levelOf = new Map<AnyNodeId, AnyNodeId | null>()
  private readonly dirtyLevels = new Set<AnyNodeId>()
  constructor(private readonly nodes: Map<AnyNodeId, AnyNode>) {}

  node(before: AnyNode | undefined, after: AnyNode | undefined): void {
    if (before?.type === 'element' || before?.type === 'element-type')
      this.elementReferences(before, remove)
    if (after?.type === 'element' || after?.type === 'element-type')
      this.elementReferences(after, add)
    if (before?.type !== after?.type) {
      if (before) remove(this.kind, before.type, before.id)
      if (after) add(this.kind, after.type, after.id)
    }
    if (!before || !after || before.parentId !== after.parentId) {
      if (before) remove(this.parent, before.parentId as AnyNodeId | null, before.id)
      if (after) add(this.parent, after.parentId as AnyNodeId | null, after.id)
    }
    if (!before || !after || before.parentId !== after.parentId || before.type !== after.type)
      this.dirtyLevels.add((after ?? before)!.id)
  }
  private elementReferences(node: AnyNode, update: typeof add): void {
    this.elementReferenceWrites++
    const reference = (index: Map<AnyNodeId, Set<AnyNodeId>>, id: unknown) => {
      if (typeof id === 'string' && id !== 'ground') update(index, id as AnyNodeId, node.id)
    }
    if (node.type === 'element') {
      reference(this.byType, node.typeId)
      reference(this.byHost, node.hostedBy?.hostId)
      reference(this.byAssembly, node.partOf?.assemblyId)
      reference(this.bySupport, node.supportedBy?.nodeId)
      reference(this.byContainer, node.containedIn)
    } else if (node.type === 'element-type' && Array.isArray(node.parts)) {
      for (const part of node.parts) reference(this.byType, part?.typeId)
    }
  }
  collectionChange(before: Collection | undefined, after: Collection | undefined): void {
    if (before)
      for (const id of before.nodeIds) {
        remove(this.collection, before.id, id)
        remove(this.memberships, id, before.id)
      }
    if (after)
      for (const id of after.nodeIds) {
        add(this.collection, after.id, id)
        add(this.memberships, id, after.id)
      }
  }
  /** Initial hydration has no prior memberships or descendants to invalidate. */
  *hydrateLevels(): Generator<void> {
    for (const id of this.nodes.keys()) {
      let current = this.nodes.get(id)
      const seen = new Set<AnyNodeId>()
      let level: AnyNodeId | null = null
      while (current && !seen.has(current.id)) {
        if (current.type === 'level') {
          level = current.id
          break
        }
        if (this.levelOf.has(current.id)) {
          level = this.levelOf.get(current.id)!
          break
        }
        seen.add(current.id)
        current = this.nodes.get(current.parentId as AnyNodeId)
      }
      this.levelOf.set(id, level)
      add(this.level, level, id)
      yield
    }
    this.dirtyLevels.clear()
  }
  flushLevels(): void {
    const visited = new Set<AnyNodeId>()
    const visit = (id: AnyNodeId, inherited: AnyNodeId | null) => {
      if (visited.has(id)) return
      visited.add(id)
      const node = this.nodes.get(id)
      const level = node?.type === 'level' ? id : inherited
      if (this.levelOf.has(id)) remove(this.level, this.levelOf.get(id)!, id)
      this.levelOf.delete(id)
      if (node) {
        add(this.level, level, id)
        this.levelOf.set(id, level)
      }
      for (const child of this.parent.get(id) ?? []) visit(child, level)
    }
    for (const id of this.dirtyLevels) {
      let parent = this.nodes.get(this.nodes.get(id)?.parentId as AnyNodeId)
      const seen = new Set<AnyNodeId>([id])
      while (parent && parent.type !== 'level') {
        if (seen.has(parent.id)) {
          parent = undefined
          break
        }
        seen.add(parent.id)
        parent = this.nodes.get(parent.parentId as AnyNodeId)
      }
      visit(id, parent?.id ?? null)
    }
    this.dirtyLevels.clear()
  }
}
