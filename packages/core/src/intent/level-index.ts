import { verticalSurfaceKinds } from '../registry/surface-host'
import { diffRegisteredNodeRecords, queryNodes } from '../runtime/node-queries'
import { mirroredEdits, nodeRecordVersion, recordBase, recordEdits } from '../runtime/record-edits'
import { ELEMENT_BASE_KINDS } from '../schema/element-base-kinds'
import { FREE_ELEMENT_CLASSES } from '../schema/element-classes'
import type { AnyNode } from '../schema/types'
import { IntentIndexes } from './indexes'
import { boundaryChildren, hasVerticalExtent, VerticalLevelIndexes } from './vertical-levels'

// Rooms, walls and floors read what bounds a level, and settling a scene reads rooms, walls and
// floors. So the index stands apart from `graph.ts`, which settles.
/** Internal to `graph.ts`, which fills it. */
export const indexesByNodes = new WeakMap<object, IntentIndexes>()
export function retainIntentIndexes(nodes: object, indexes: IntentIndexes): void {
  indexesByNodes.set(nodes, new IntentIndexes(indexes))
}

type VerticalCache = {
  nodes: Readonly<Record<string, AnyNode>>
  indexes: VerticalLevelIndexes
  version?: number
  sources?: AnyNode[]
}
const verticalCaches = new WeakMap<object, VerticalCache>()
/** The scenes last read, newest first: a closed one goes with whoever held it. */
const recentScenes: WeakRef<object>[] = []
/** Immutable boundaries update from the document's changed-id index; mutable drafts use revisions. */
export function verticalLevelIndexes(
  nodes: Readonly<Record<string, AnyNode>>,
): VerticalLevelIndexes {
  const edited = mirroredEdits(nodes)
  if (edited) return verticalLevelIndexes(edited)
  const version = nodeRecordVersion(nodes)
  const cached = verticalCaches.get(nodes)
  if (cached && version !== undefined && cached.version === version) return cached.indexes
  let indexes: VerticalLevelIndexes | undefined
  const base = recordBase(nodes)
  if (base && version !== undefined) {
    indexes = new VerticalLevelIndexes(verticalLevelIndexes(base))
    for (const id of recordEdits(nodes)!.keys()) indexes.node(base[id], nodes[id])
  }
  if (!indexes && !cached && version !== undefined) {
    for (const scene of recentScenes) {
      const previous = verticalCaches.get(scene.deref()!)
      if (!previous) continue
      const changed =
        recordEdits(nodes, previous.nodes)?.keys() ??
        diffRegisteredNodeRecords(previous.nodes, nodes)
      if (!changed) continue
      indexes = new VerticalLevelIndexes(previous.indexes)
      for (const id of changed) indexes.node(previous.nodes[id], nodes[id])
      break
    }
  }
  let sources: AnyNode[] | undefined
  if (!indexes) {
    const retained = indexesByNodes.get(nodes)
    if (retained && !cached && version !== undefined)
      indexes = new VerticalLevelIndexes(retained.vertical)
    else {
      const { local, global } = verticalSurfaceKinds()
      sources = queryNodes(nodes, {
        type: [
          'element',
          ...FREE_ELEMENT_CLASSES,
          'floor-opening',
          ...local,
          ...Object.keys(ELEMENT_BASE_KINDS),
        ],
      })
      if (sources.some(hasVerticalExtent)) sources.push(...queryNodes(nodes, { type: global }))
      if (
        cached?.sources &&
        sources.length === cached.sources.length &&
        sources.every((n, i) => n === cached.sources![i])
      )
        return cached.indexes
      indexes = new VerticalLevelIndexes(cached?.indexes)
      const before = new Map(cached?.sources?.map((n) => [n.id, n]))
      for (const node of sources) {
        if (before.get(node.id) !== node) indexes.node(before.get(node.id), node)
        before.delete(node.id)
      }
      for (const node of before.values()) indexes.node(node, undefined)
    }
  }
  indexes.flush(nodes)
  const next = { nodes, indexes, version, sources }
  verticalCaches.set(nodes, next)
  if (version !== undefined) {
    recentScenes.unshift(new WeakRef(nodes))
    if (recentScenes.length > 8) recentScenes.pop()
  }
  return indexes
}
export function levelBoundaries(
  nodes: Readonly<Record<string, AnyNode>>,
  levelId: string,
): AnyNode[] {
  return boundaryChildren(nodes, levelId, verticalLevelIndexes(nodes))
}
export function boundsLevel(
  nodes: Readonly<Record<string, AnyNode>>,
  node: AnyNode,
  levelId: string,
): boolean {
  return (
    node.parentId === levelId ||
    !!verticalLevelIndexes(nodes).boundingLevels.get(levelId)?.has(node.id)
  )
}

/** Physical presence through a crossing host; plan-only display lists never affect picking. */
export function nodeCrossesLevel(
  node: AnyNode,
  levelId: string,
  nodes: Record<string, AnyNode>,
): boolean {
  const crossed = verticalLevelIndexes(nodes).crossedLevels.get(levelId)
  if (!crossed?.size) return false
  const seen = new Set<string>()
  let current: AnyNode | undefined = node
  while (current && !seen.has(current.id)) {
    if (crossed.has(current.id)) return true
    seen.add(current.id)
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return false
}
