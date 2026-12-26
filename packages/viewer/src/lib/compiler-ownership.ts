import {
  type AnyNode,
  type AnyNodeId,
  getEffectiveNode,
  isNodeKindEnabled,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { ViewerEngine } from '../engine'

/**
 * The node as it is drawn now and what draws it. Both come from the same node: a preview may give
 * it another construction, and with it another builder. A worker is sent this node too.
 */
export function drawnNode(stored: AnyNode) {
  const node = getEffectiveNode(stored)
  return { node, definition: nodeRegistry.forNode(node) }
}

export function canCompileNode(node: AnyNode, engine?: ViewerEngine | null): boolean {
  if (engine?.compiler.islandNodes.has(node.id)) return false
  const { node: effective, definition } = drawnNode(node)
  if (!definition || !isNodeKindEnabled(node.type, useScene.document.installedPlugins()))
    return false
  if (definition.compiledGeometry) return definition.compiledGeometry.eligible?.(effective) ?? true
  if (!definition.compiledAsset?.eligible(effective)) return false
  if (
    effective !== node &&
    Object.keys(effective).some(
      (key) =>
        key !== 'position' &&
        key !== 'rotation' &&
        effective[key as keyof AnyNode] !== node[key as keyof AnyNode],
    )
  )
    return false
  const parent = effective.parentId
    ? useScene.document.get(effective.parentId as AnyNodeId)
    : undefined
  return !parent || parent.type === 'level' || parent.type === 'wall'
}

export function ownsCompiledNode(node: AnyNode, engine?: ViewerEngine | null): boolean {
  return !!engine?.compiler.identity.nodes.has(node.id)
}

/** The outgoing owner keeps the frame until its replacement publishes. Preclaim pending leaves. */
export function rendersCompiled(node: AnyNode, engine?: ViewerEngine | null): boolean {
  return (
    !!engine &&
    !engine.compiler.emptyNodes.has(node.id) &&
    (ownsCompiledNode(node, engine) ||
      (!sceneRegistry.mounted.has(node.id) && canCompileNode(node, engine)))
  )
}
