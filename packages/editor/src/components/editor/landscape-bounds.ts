import { type AnyNode, sceneRegistry } from '@pascal-app/core'
import { familyForNode, viewerContribution, worldBounds } from '@pascal-app/viewer'
import { Box3, type Object3D } from 'three'

/** Grows `bounds` by a node as a camera frames it: its own way where its kind has one. */
export function expandByNode(
  bounds: Box3,
  node: AnyNode | undefined,
  object: Object3D,
  precise?: boolean,
) {
  const framing = node && viewerContribution(node)?.framing
  if (framing) framing.expand(bounds, object)
  else bounds.union(worldBounds(object, undefined, precise))
}

/**
 * What a project shows before its house is drawn: the sculpted ground and what grows on it. Empty
 * for a flat, bare lot.
 */
export function landscapeBounds(nodes: readonly AnyNode[]): Box3 {
  const bounds = new Box3()
  const landscape = nodes.filter((node) => familyForNode(node) === 'site')
  const stands = (node: AnyNode) => viewerContribution(node)?.framing?.stands?.(node) ?? true
  if (!landscape.some(stands)) return bounds
  for (const node of landscape) {
    const object = sceneRegistry.nodes.get(node.id)
    if (object) expandByNode(bounds, node, object, true)
  }
  return bounds
}
