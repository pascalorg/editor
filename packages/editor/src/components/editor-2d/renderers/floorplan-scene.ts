import {
  type AnyNode,
  type AnyNodeId,
  nodeRegistry,
  useScene,
  useSceneNodeSelector,
} from '@pascal-app/core'
import { useCallback, useSyncExternalStore } from 'react'
import { getFloorplanNodeExtension } from '../../../lib/floorplan/floorplan-extension'
import { computeAffectedSiblingIds, FloorplanSiblingIndex } from './floorplan-invalidation'

type Nodes = Record<string, AnyNode>
const listeners = new Map<AnyNodeId, Set<() => void>>()
const topologyListeners = new Set<() => void>()
const entrySnapshots = new Map<AnyNodeId, Nodes>()
const levelDataEntries = new Map<AnyNodeId, number>()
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
  const definition = nodeRegistry.get(after.type)
  // Containers establish the plan frame. Scoped and linked entries carry context
  // overrides, so refresh their descriptors when that context changes.
  if (
    (!definition?.floorplan && children(after).length > 0) ||
    (definition?.floorplanScope && definition.floorplanScope !== 'level') ||
    getFloorplanNodeExtension(definition)?.resolveForDrawing
  )
    return true
  const linked = definition?.floorplanLinkedLevelIds
  return !!linked && !sameIds(linked(before), linked(after))
}

function attach() {
  if (unsubscribe) return
  previous = topology = useScene.document.view().nodes
  const index = new FloorplanSiblingIndex()
  for (const kind of ['wall', 'gutter'])
    for (const node of useScene.document.byKind(kind)) index.update(node, true)
  unsubscribe = useScene.document.subscribe((commit) => {
    const nodes: Nodes = useScene.document.view().nodes
    const ids = [...commit.changedIds]
    const affected = computeAffectedSiblingIds(ids, previous, new Map(), index)
    for (const id of ids) index.update(previous[id], false)
    for (const id of ids) index.update(nodes[id], true)
    for (const id of computeAffectedSiblingIds(ids, nodes, new Map(), index)) affected.add(id)
    // A level precompute may place a dimension on a different member of a
    // facade, or depend on a column/opening. Retain that declared scope while
    // dimensions or grid labels are shown; junction-only invalidation cannot cover it.
    const changedParents = new Set<string>()
    for (const snapshot of [previous, nodes]) {
      for (const id of ids) {
        const changed = snapshot[id]
        if (changed && nodeRegistry.get(changed.type)?.floorplanScope === 'building') {
          const levels = 'showOnLevels' in changed ? changed.showOnLevels : undefined
          const building = changed.parentId ? snapshot[changed.parentId] : undefined
          if (building && 'children' in building)
            for (const childId of building.children) {
              const child = snapshot[childId]
              if (child?.type === 'level' && (!levels || levels.includes(child.id)))
                changedParents.add(child.id)
            }
        }
        let parentId = changed?.parentId
        while (parentId && !changedParents.has(parentId)) {
          changedParents.add(parentId)
          parentId = snapshot[parentId]?.parentId
        }
      }
    }
    for (const id of levelDataEntries.keys()) {
      const parentId = nodes[id]?.parentId
      if (parentId && changedParents.has(parentId)) affected.add(id)
    }
    if (ids.some((id) => changesTopology(previous[id], nodes[id]))) {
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
const readTopology = () => (unsubscribe ? topology : useScene.document.view().nodes)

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
      if (levelData) levelDataEntries.set(id, (levelDataEntries.get(id) ?? 0) + 1)
      // Catch a commit between render and subscription.
      entrySnapshots.set(id, useScene.document.view().nodes)
      return () => {
        if (levelData) {
          const remaining = (levelDataEntries.get(id) ?? 1) - 1
          if (remaining) levelDataEntries.set(id, remaining)
          else levelDataEntries.delete(id)
        }
        set.delete(notify)
        if (!set.size) {
          listeners.delete(id)
          entrySnapshots.delete(id)
        }
        detach()
      }
    },
    [id, levelData],
  )
  const read = useCallback(() => entrySnapshots.get(id) ?? useScene.document.view().nodes, [id])
  useSyncExternalStore(subscribe, read, read)
  useSceneNodeSelector(
    useCallback(
      (nodes) => {
        const node = nodes[id]
        const dependencies: (AnyNode | undefined)[] = [node]
        if (!node) return dependencies
        const definition = nodeRegistry.get(node.type)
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
  return useScene.document.view().nodes
}
