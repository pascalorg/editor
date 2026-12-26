import { queryNodes } from '../runtime/node-queries'
import type { AnyNode } from '../schema/types'

type Nodes = Readonly<Record<string, AnyNode | undefined>>
type NodeOf<K extends AnyNode['type']> = Extract<AnyNode, { type: K }>

/** The node with this id when it is of this kind; undefined for anything else. */
export function nodeAt<K extends AnyNode['type']>(
  nodes: Nodes,
  id: string | null | undefined,
  kind: K,
): NodeOf<K> | undefined {
  const node = id ? nodes[id] : undefined
  return node?.type === kind ? (node as NodeOf<K>) : undefined
}

/** Every node of this kind, or those of one container, in scene order. Reads the kind index. */
export function nodesOfKind<K extends AnyNode['type']>(
  nodes: Nodes,
  kind: K,
  parentId?: string | null,
): NodeOf<K>[] {
  return queryNodes(nodes, { type: kind, parentId }) as NodeOf<K>[]
}

/** The nodes of this kind a container lists, in its own order. */
export function childrenAt<K extends AnyNode['type']>(
  nodes: Nodes,
  parent: { children?: readonly string[] } | null | undefined,
  kind: K,
): NodeOf<K>[] {
  return (parent?.children ?? []).flatMap((id) => nodeAt(nodes, id, kind) ?? [])
}

/** The node itself or the nearest one above it of this kind. A parent cycle ends the walk. */
export function ancestorAt<K extends AnyNode['type']>(
  nodes: Nodes,
  start: AnyNode | null | undefined,
  kind: K,
): NodeOf<K> | undefined {
  const seen = new Set<string>()
  let node = start
  while (node && !seen.has(node.id)) {
    if (node.type === kind) return node as NodeOf<K>
    seen.add(node.id)
    node = node.parentId ? nodes[node.parentId] : undefined
  }
  return undefined
}
