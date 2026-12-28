import type { AnyNode } from '../schema'

type NodesRecord = Readonly<Record<string, AnyNode>>
export function sameMapSnapshot(
  byId: Map<string, AnyNode>,
  snapshot: readonly (readonly [string, AnyNode])[],
): boolean {
  if (byId.size !== snapshot.length) return false
  let i = 0
  for (const [k, v] of byId) {
    const pair = snapshot[i++]!
    if (pair[0] !== k || !Object.is(pair[1], v)) return false
  }
  return true
}

const recordFromMapCache = new WeakMap<
  Map<string, AnyNode>,
  { snapshot: readonly (readonly [string, AnyNode])[]; record: NodesRecord }
>()

const childrenParentCache = new WeakMap<
  Map<string, AnyNode>,
  { snapshot: readonly (readonly [string, AnyNode])[]; map: Map<string, AnyNode> }
>()

function parentsByChild(byId: Map<string, AnyNode>) {
  const cached = childrenParentCache.get(byId)
  let parentByChild = cached && sameMapSnapshot(byId, cached.snapshot) ? cached.map : undefined
  if (!parentByChild) {
    parentByChild = new Map()
    for (const candidate of byId.values()) {
      if (!('children' in candidate) || !Array.isArray(candidate.children)) continue
      for (const child of candidate.children as unknown[]) {
        const childId =
          typeof child === 'string'
            ? child
            : child !== null && typeof child === 'object' && 'id' in child
              ? (child as { id?: unknown }).id
              : undefined
        if (typeof childId === 'string' && !parentByChild.has(childId)) {
          parentByChild.set(childId, candidate)
        }
      }
    }
    childrenParentCache.set(byId, { snapshot: Array.from(byId.entries()), map: parentByChild })
  }
  return parentByChild
}

export function recordFromMap(byId: Map<string, AnyNode>): NodesRecord {
  const cached = recordFromMapCache.get(byId)
  if (cached && sameMapSnapshot(byId, cached.snapshot)) return cached.record
  const parentOf = parentsByChild(byId)
  const out: Record<string, AnyNode> = Object.create(null)
  for (const [id, node] of byId) {
    const hasValidParent = Boolean(node.parentId && byId.has(node.parentId))
    const inferredParent = parentOf.get(id)?.id
    out[id] =
      !hasValidParent && inferredParent ? ({ ...node, parentId: inferredParent } as AnyNode) : node
  }
  recordFromMapCache.set(byId, { snapshot: Array.from(byId.entries()), record: out })
  return out
}

export function findParentByChildren(nodeId: string, byId: Map<string, AnyNode>) {
  return parentsByChild(byId).get(nodeId)
}
