import {
  type AnyNode,
  type AnyNodeDefinition,
  getDrawnNode,
  isNodeKindEnabled,
  nodeRegistry,
  sceneRegistry,
  useScene,
} from '@pascal-app/core'
import type { ViewerEngine } from '../engine'
import { hasVisualLods } from './visual-lod'

/**
 * The node as it is drawn now and what draws it. Both come from the same node: a preview may give
 * it another construction, and with it another builder. A worker is sent this node too.
 */
export function drawnNode(stored: AnyNode): {
  node: AnyNode
  definition: AnyNodeDefinition | undefined
} {
  const node = getDrawnNode(stored)
  return { node, definition: nodeRegistry.forNode(node) }
}

/** Whether the compiler draws such a node, by its kind and by what this one is made of. */
export function isCompiledNode(node: AnyNode): boolean {
  const definition = nodeRegistry.forNode(node)
  if (!definition || !isNodeKindEnabled(node.type, useScene.document.installedPlugins()))
    return false
  if (definition.compiledGeometry) return definition.compiledGeometry.eligible?.(node) ?? true
  return definition.compiledAsset?.eligible(node) ?? false
}

export function canCompileNode(node: AnyNode, engine?: ViewerEngine | null): boolean {
  if (engine?.compiler.islandNodes.has(node.id)) return false
  const { node: effective, definition } = drawnNode(node)
  if (!isCompiledNode(effective)) return false
  if (definition!.compiledGeometry) return true
  // The linked copies of a storey each choose the detail of its models by their own distance, so
  // those stay mounted there.
  if (
    hasVisualLods(effective) &&
    useScene.document
      .byKind('level')
      .some(
        (level) =>
          level.type === 'level' && level.instanceOf?.prototypeLevelId === effective.parentId,
      )
  )
    return false
  const parent = effective.parentId
    ? useScene.document.transient.standing(effective.parentId)
    : undefined
  return !parent || parent.type === 'level' || parent.type === 'wall'
}

/** Nothing else draws a compiled-geometry kind before its first publication. */
export function drawnBeforeCompile(node: AnyNode): boolean {
  const definition = nodeRegistry.forNode(node)
  return !!definition?.compiledAsset && !definition.compiledGeometry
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
