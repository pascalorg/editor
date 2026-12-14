import { ELEMENT_ROOT_KINDS } from '../schema/element-classes'

/** Preserve root order while removing invalid entries and recovering independent elements/types. */
export function normalizeSceneRoots<Id extends string>(
  nodes: Readonly<Record<string, unknown>>,
  rootNodeIds: readonly Id[],
): Id[] {
  const nodeAt = (id: string) =>
    Object.hasOwn(nodes, id)
      ? (nodes[id] as { type?: string; parentId?: unknown } | undefined)
      : undefined
  const parentlessRoots = [...new Set(rootNodeIds)].filter((id) => {
    const node = nodeAt(id)
    return node && node.parentId == null
  })
  const hasSite = parentlessRoots.some((id) => nodeAt(id)?.type === 'site')
  const roots = hasSite
    ? parentlessRoots.filter((id) => {
        const type = nodeAt(id)?.type ?? ''
        return type === 'site' || ELEMENT_ROOT_KINDS.has(type)
      })
    : parentlessRoots
  const included = new Set<string>(roots)
  const missing = Object.keys(nodes).filter((id) => {
    const node = nodeAt(id)
    return !included.has(id) && node?.parentId == null && ELEMENT_ROOT_KINDS.has(node?.type ?? '')
  })
  return [...roots, ...(missing.sort() as Id[])]
}
