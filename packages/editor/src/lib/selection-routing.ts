import {
  type AnyNode,
  type AnyNodeId,
  type BuildingNode,
  emitter,
  isNativeRoof,
  isRegistrySelectable,
  nodeRegistry,
  resolveSelectionProxyId,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import type { SelectionModifierKeys } from '@pascal-app/viewer/ui'
import useEditor from '../store/use-editor'
import { deleteByHand } from './edit-consent'
import { emitDeleteSFX } from './sfx-bus'

export function isSelectableSiteNode(
  node: AnyNode,
  nodes: Readonly<Record<string, AnyNode | undefined>>,
): boolean {
  return isRegistrySelectable(node) && !!node.parentId && nodes[node.parentId]?.type === 'site'
}

export function resolveCanvasBuildingId(
  node: AnyNode,
  nodes: Record<string, AnyNode>,
): BuildingNode['id'] | null {
  const visited = new Set<string>()
  let current: AnyNode | undefined = node
  while (current && !visited.has(current.id)) {
    if (current.type === 'building') return current.id
    visited.add(current.id)
    current = current.parentId ? nodes[current.parentId] : undefined
  }
  return null
}

export function enterBuildingFromCanvas(node: AnyNode): boolean {
  if (useEditor.getState().phase !== 'site' || useEditor.getState().mode !== 'select') return false
  const buildingId = resolveCanvasBuildingId(node, useScene.getState().nodes)
  if (!buildingId) return false
  useViewer.getState().setSelection({ buildingId, selectedIds: [] })
  useEditor.getState().setPhase('building')
  return true
}

/**
 * A floor-plan click from site, entry or background hit alike: a hit on any of
 * a building's elements picks that building and goes inside, as in 3D.
 */
export function enterBuildingFromPlanHit(hitId: string | null): boolean {
  const node = hitId ? useScene.getState().nodes[hitId as AnyNodeId] : undefined
  return node ? enterBuildingFromCanvas(node) : false
}

/** A Delete-mode click on a plan entry: the sledgehammer, not a selection. */
/**
 * A canvas click (2D or 3D) selected `node`: publish it on
 * `selection:canvas-node-click`, which plugins listen for. In Delete mode the
 * click deletes the node instead.
 */
export function emitCanvasNodeSelection(node: AnyNode): void {
  if (useEditor.getState().mode === 'delete') {
    deleteNodeFromCanvas(node)
    return
  }
  emitter.emit('selection:canvas-node-click', node)
}

export function deleteNodeFromCanvas(node: AnyNode): void {
  const scene = useScene.getState()
  if (scene.readOnly) return

  emitDeleteSFX(node.type)
  deleteByHand([node.id as AnyNodeId])
  if (node.parentId) scene.dirtyNodes.add(node.parentId as AnyNodeId)
  useViewer.getState().setSelection({ selectedIds: [] })
  if (useViewer.getState().hoveredId === node.id) {
    useViewer.setState({ hoveredId: null })
  }
}

function shouldBypassSelectionProxy(node: AnyNode, target: AnyNode): boolean {
  if (node.id === target.id) return false
  // Kind-declared bypass (`def.selectionProxy.bypassDirectPick`): the kind
  // keeps a proxy for grouped affordances but wants a direct body click to
  // select the clicked node itself.
  return nodeRegistry.forNode(node)?.selectionProxy?.bypassDirectPick?.(node, target) ?? false
}

export function resolveCanvasSelectionNode({
  node,
  nodes,
  selectedIds,
}: {
  node: AnyNode
  nodes: Readonly<Record<string, AnyNode | undefined>>
  selectedIds: readonly string[]
}): AnyNode {
  const proxiedTarget = nodes[resolveSelectionProxyId(node, nodes)] ?? node
  let target = shouldBypassSelectionProxy(node, proxiedTarget) ? node : proxiedTarget
  const parentFrame = nodeRegistry.forNode(target)?.capabilities?.movable?.parentFrame
  if (parentFrame && !parentFrame.independent) {
    const parent = parentFrame.resolveParent(target, nodes as Readonly<Record<string, AnyNode>>)
    if (parent && selectedIds.length === 1 && selectedIds[0] === parent.id) {
      target = parent
    }
  }
  return target
}

export function isSelectionModifierActive(keys: SelectionModifierKeys): boolean {
  return keys.meta || keys.ctrl || keys.shift
}

export function resolveSelectedIdsForNodeClick({
  baseSelectedIds,
  currentSelectedIds,
  modifierKeys,
  nodeId,
  expandIdsForNode,
}: {
  baseSelectedIds?: readonly string[]
  currentSelectedIds: readonly string[]
  modifierKeys: SelectionModifierKeys
  nodeId: string
  /** Session-group expand on plain click (not on modifier/Alt). */
  expandIdsForNode?: (nodeId: string) => string[] | null
}): string[] {
  if (isSelectionModifierActive(modifierKeys)) {
    const selectedIds = baseSelectedIds ?? currentSelectedIds
    if (selectedIds.includes(nodeId)) {
      return selectedIds.filter((id) => id !== nodeId)
    }
    return [...selectedIds, nodeId]
  }

  if (modifierKeys.alt) {
    return [nodeId]
  }

  const expanded = expandIdsForNode?.(nodeId)
  if (expanded && expanded.length > 1) return expanded
  return [nodeId]
}

export function shouldPreserveSelectedRoofHostTarget({
  node,
  selectedIds,
  armedRoofId,
}: {
  node: AnyNode
  selectedIds: readonly string[]
  armedRoofId: string | null
}): boolean {
  return (
    isNativeRoof(node) &&
    armedRoofId === node.id &&
    selectedIds.length === 1 &&
    selectedIds[0] === node.id
  )
}
