import {
  type AnyNode,
  type AnyNodeId,
  floorplanNodeLevelIds,
  nodeAt,
  nodeRegistry,
  useScene,
  useSceneNodeSelector,
  verticalLevelIndexes,
} from '@pascal-app/core'
import { useCallback, useSyncExternalStore } from 'react'
import { getFloorplanNodeExtension } from '../../../lib/floorplan/floorplan-extension'
import { computeAffectedSiblingIds, FloorplanSiblingIndex } from './floorplan-invalidation'

type Nodes = Record<string, AnyNode>
const listeners = new Map<AnyNodeId, Set<() => void>>()
const topologyListeners = new Set<() => void>()
const entrySnapshots = new Map<AnyNodeId, Nodes>()
const levelDataEntries = new Map<AnyNodeId, Map<string | undefined, number>>()
let siblingIndex: FloorplanSiblingIndex | undefined
let topology: Nodes
let previous: Nodes
let unsubscribe: (() => void) | undefined

function sameIds(a: readonly string[] = [], b: readonly string[] = []): boolean {
  return a.length === b.length && a.every((id, index) => id === b[index])
}

function changesTopology(before: AnyNode | undefined, after: AnyNode | undefined): boolean {
  if (!before || !after || before.type !== after.type || before.parentId !== after.parentId)
    return true
  const children = (node: AnyNode) => ('children' in node ? (node.children as AnyNodeId[]) : [])
  if (!sameIds(children(before), children(after))) return true
  const beforeLevels = 'showOnLevels' in before ? before.showOnLevels : undefined
  const afterLevels = 'showOnLevels' in after ? after.showOnLevels : undefined
  if (
    beforeLevels !== afterLevels &&
    (!beforeLevels || !afterLevels || !sameIds(beforeLevels, afterLevels))
  )
    return true
  if (after.type === 'level') return true
  const definition = nodeRegistry.forNode(after)
  // Containers establish the plan frame. Scoped and linked entries carry context
  // overrides, so refresh their descriptors when that context changes.
  if (
    (!definition?.floorplan && children(after).length > 0) ||
    (definition?.floorplanScope && definition.floorplanScope !== 'level') ||
    getFloorplanNodeExtension(definition)?.resolveForDrawing
  )
    return true
  const linked = definition?.floorplanLinkedLevelIds
  return (
    !!linked &&
    !sameIds(linked(before, previous), linked(after, useScene.document.retainedView().nodes))
  )
}

function attach() {
  if (unsubscribe) return
  previous = topology = useScene.document.retainedView().nodes
  const index = new FloorplanSiblingIndex()
  siblingIndex = index
  for (const kind of ['wall', 'gutter'])
    for (const node of useScene.document.byKind(kind)) index.update(node, true, previous)
  unsubscribe = useScene.document.subscribe((commit) => {
    const nodes: Nodes = useScene.document.retainedView().nodes
    const ids = [...commit.changedIds]
    const affected = computeAffectedSiblingIds(ids, previous, new Map(), index)
    const reindex = new Set(ids)
    if (ids.some((id) => [previous[id]?.type, nodes[id]?.type].includes('level'))) {
      for (const node of useScene.document.byKind('wall')) reindex.add(node.id)
    }
    for (const id of reindex) index.update(previous[id], false, previous)
    for (const id of reindex) index.update(nodes[id], true, nodes)
    for (const id of computeAffectedSiblingIds(ids, nodes, new Map(), index)) affected.add(id)
    // A level precompute may place a dimension on a different member of a
    // facade, or depend on a column/opening. Retain that declared scope while
    // dimensions or grid labels are shown; junction-only invalidation cannot cover it.
    const changedParents = new Set<string>()
    for (const snapshot of [previous, nodes]) {
      for (const id of ids) {
        const changed = snapshot[id]
        if (changed && nodeRegistry.forNode(changed)?.floorplanScope === 'building') {
          const levels = 'showOnLevels' in changed ? changed.showOnLevels : undefined
          const building = changed.parentId ? snapshot[changed.parentId] : undefined
          if (building && 'children' in building)
            for (const childId of building.children) {
              const child = nodeAt(snapshot, childId, 'level')
              if (child && (!levels || levels.includes(child.id))) changedParents.add(child.id)
            }
        }
        if (changed)
          for (const levelId of floorplanNodeLevelIds(changed, snapshot))
            changedParents.add(levelId)
        let parentId = changed?.parentId
        while (parentId && !changedParents.has(parentId)) {
          changedParents.add(parentId)
          parentId = snapshot[parentId]?.parentId
        }
      }
    }
    for (const [id, levels] of levelDataEntries) {
      for (const levelId of levels.keys()) {
        const memberships = levelId
          ? [levelId]
          : nodes[id]
            ? floorplanNodeLevelIds(nodes[id]!, nodes)
            : []
        if (memberships.some((level) => changedParents.has(level))) affected.add(id)
      }
    }
    const crossingOpeningChanged = ids.some((id) =>
      [previous, nodes].some((snapshot) => {
        const parent = snapshot[id]?.parentId
        const host = parent ? snapshot[parent] : undefined
        return (
          parent &&
          (verticalLevelIndexes(snapshot).members.get(parent)?.crossed.length ||
            (host && 'showOnLevels' in host && host.showOnLevels))
        )
      }),
    )
    const membershipChanged = ids.some((id) => {
      const before = previous[id],
        after = nodes[id]
      return (
        before &&
        after &&
        !sameIds(floorplanNodeLevelIds(before, previous), floorplanNodeLevelIds(after, nodes))
      )
    })
    if (
      crossingOpeningChanged ||
      membershipChanged ||
      ids.some((id) => changesTopology(previous[id], nodes[id]))
    ) {
      topology = nodes
      for (const listener of topologyListeners) listener()
    }
    previous = nodes
    for (const id of affected) {
      if (!listeners.has(id)) continue
      entrySnapshots.set(id, nodes)
      for (const listener of listeners.get(id)!) listener()
    }
  })
}

function detach() {
  if (listeners.size || topologyListeners.size) return
  unsubscribe?.()
  unsubscribe = undefined
  siblingIndex = undefined
  entrySnapshots.clear()
}

const subscribeTopology = (notify: () => void) => {
  attach()
  topologyListeners.add(notify)
  return () => {
    topologyListeners.delete(notify)
    detach()
  }
}
const readTopology = () => (unsubscribe ? topology : useScene.document.retainedView().nodes)

export function useFloorplanTopology(): Nodes {
  return useSyncExternalStore(subscribeTopology, readTopology, readTopology)
}

export function useFloorplanEntryNodes(
  id: AnyNodeId,
  visibilityRootId: AnyNodeId | undefined,
  context:
    | { parent: AnyNode | null; children: AnyNode[]; siblings: AnyNode[]; trackAllNodes?: boolean }
    | undefined,
  levelDataVisible: boolean,
  planLevelId?: string,
): Nodes {
  const type = useScene.document.get(id)?.type
  const levelData =
    levelDataVisible && type ? nodeRegistry.get(type)?.computeFloorplanLevelData : undefined
  const subscribe = useCallback(
    (notify: () => void) => {
      attach()
      let set = listeners.get(id)
      if (!set) {
        set = new Set()
        listeners.set(id, set)
      }
      set.add(notify)
      if (levelData) {
        const levels = levelDataEntries.get(id) ?? new Map()
        levels.set(planLevelId, (levels.get(planLevelId) ?? 0) + 1)
        levelDataEntries.set(id, levels)
      }
      // Catch a commit between render and subscription.
      entrySnapshots.set(id, useScene.document.retainedView().nodes)
      return () => {
        if (levelData) {
          const levels = levelDataEntries.get(id)!
          const remaining = (levels.get(planLevelId) ?? 1) - 1
          if (remaining) levels.set(planLevelId, remaining)
          else levels.delete(planLevelId)
          if (!levels.size) levelDataEntries.delete(id)
        }
        set.delete(notify)
        if (!set.size) {
          listeners.delete(id)
          entrySnapshots.delete(id)
        }
        detach()
      }
    },
    [id, levelData, planLevelId],
  )
  const read = useCallback(
    () => entrySnapshots.get(id) ?? useScene.document.retainedView().nodes,
    [id],
  )
  useSyncExternalStore(subscribe, read, read)
  useSceneNodeSelector(
    useCallback(
      (nodes) => {
        const node = nodes[id]
        const dependencies: (AnyNode | undefined)[] = [node]
        if (!node) return dependencies
        const definition = nodeRegistry.forNode(node)
        const seen = new Set<string>()
        const readAncestor = (parentId: string | null | undefined) => {
          while (parentId && !seen.has(parentId)) {
            seen.add(parentId)
            const parent = nodes[parentId]
            dependencies.push(parent)
            parentId = parent?.parentId
          }
        }
        readAncestor(node.parentId)
        readAncestor(visibilityRootId)
        const children = 'children' in node ? (node.children as AnyNodeId[]) : []
        for (const childId of children) dependencies.push(nodes[childId])
        for (const dependencyId of definition?.floorplanDependencies?.(node, nodes) ?? []) {
          dependencies.push(nodes[dependencyId])
          readAncestor(nodes[dependencyId]?.parentId)
        }
        if (context) {
          readAncestor(context.parent?.id)
          for (const related of [...context.children, ...context.siblings])
            dependencies.push(nodes[related.id])
        }
        // Wall junctions and opening hosts use the bounded invalidation above.
        // Other sibling builders retain their declared dependency on their peers.
        if (
          definition?.floorplanDependsOnSiblings &&
          !['wall', 'door', 'window', 'gutter'].includes(node.type)
        ) {
          const parent = node.parentId ? nodes[node.parentId] : undefined
          if (parent && 'children' in parent)
            for (const sibling of parent.children as AnyNodeId[]) dependencies.push(nodes[sibling])
        }
        if (context?.trackAllNodes) dependencies.push(...Object.values(nodes))
        return dependencies
      },
      [id, visibilityRootId, context],
    ),
  )
  return useScene.document.retainedView().nodes
}

export function affectedFloorplanSiblingIds(
  ids: readonly AnyNodeId[],
  nodes: Nodes,
  overrides: Map<string, Record<string, unknown>>,
): Set<AnyNodeId> {
  return computeAffectedSiblingIds(ids, nodes, overrides, siblingIndex)
}
