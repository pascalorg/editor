import { isElementNode } from '../schema/element-classes'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'

/** Include semantic ancestors and shared definitions before the active level's geometry. */
export function sceneLoadStages(snapshot: SceneSnapshot, activeLevel?: string): SceneSnapshot[] {
  const nodes = snapshot.nodes
  const levels = Object.values(nodes).filter((node) => node.type === 'level')
  const active =
    levels.find((node) => node.id === activeLevel) ??
    levels.find((node) => node.level === 0) ??
    levels[0]
  if (!active || levels.length < 2) return [snapshot]
  const levelOf = new Map<string, string | null>()
  const findLevel = (node: AnyNode): string | null => {
    if (levelOf.has(node.id)) return levelOf.get(node.id)!
    const visited = new Set<string>()
    let current: AnyNode | undefined = node
    let level: string | null = null
    while (current && !visited.has(current.id)) {
      if (current.type === 'level') {
        level = current.id
        break
      }
      if (levelOf.has(current.id)) {
        level = levelOf.get(current.id)!
        break
      }
      visited.add(current.id)
      const parent: string | null | undefined = isElementNode(current)
        ? (current.containedIn ?? current.parentId)
        : current.parentId
      current = parent ? nodes[parent as AnyNodeId] : undefined
    }
    for (const id of visited) levelOf.set(id, level)
    return level
  }
  const visible = new Set<AnyNodeId>()
  for (const node of Object.values(nodes)) {
    const level = findLevel(node)
    if (level === null || level === active.id || node.type === 'level') visible.add(node.id)
  }
  // Parent chains, type references and explicit hosts must be coherent at every publication.
  const include = (id: AnyNodeId | null | undefined) => {
    if (!id || visible.has(id) || !nodes[id]) return
    visible.add(id)
    addDependencies(nodes[id]!)
  }
  const addDependencies = (node: AnyNode) => {
    include(node.parentId as AnyNodeId | null)
    if (isElementNode(node)) {
      include(node.typeId)
      include(node.hostedBy?.hostId)
    }
    if (node.type === 'element-type') for (const part of node.parts ?? []) include(part.typeId)
  }
  for (const id of visible) addDependencies(nodes[id]!)
  const total = Object.keys(nodes).length
  // Each publication rebuilds the document indexes and mounts its renderers.
  // Avoid doing most of that work twice for a large floor plus a modest
  // remainder (typically a roof). Keep the preview for large later floors.
  if (
    visible.size === total ||
    (visible.size >= 2000 && visible.size >= total * 0.65 && total - visible.size <= 2500)
  )
    return [snapshot]
  const first: SceneSnapshot = { ...snapshot, nodes: {}, collections: {} }
  for (const id of visible) {
    const node = nodes[id]!
    first.nodes[id] =
      'children' in node && Array.isArray(node.children)
        ? ({
            ...node,
            children: node.children.filter((child) => visible.has(child as AnyNodeId)),
          } as AnyNode)
        : node
  }
  for (const [id, collection] of Object.entries(snapshot.collections))
    first.collections[id as keyof typeof first.collections] = {
      ...collection,
      nodeIds: collection.nodeIds.filter((id) => visible.has(id)),
    }
  first.rootNodeIds = snapshot.rootNodeIds.filter((id) => visible.has(id))
  return [first, snapshot]
}
