import { type AnyNode, nodeRegistry, queryNodes } from '@pascal-app/core'
import {
  installedContribution,
  installedContributionOfKind,
  type ViewerContribution,
} from '../../../lib/viewer-contribution'

type Nodes = Readonly<Record<string, AnyNode>>

/** The kinds that the scene has installed and that tell the viewer `key`. */
export function contributingKinds(key: keyof ViewerContribution): AnyNode['type'][] {
  const kinds: AnyNode['type'][] = []
  for (const [kind] of nodeRegistry.entries())
    if (installedContributionOfKind(kind)?.[key]) kinds.push(kind as AnyNode['type'])
  return kinds
}

/** The nodes whose kind tells the viewer `key`, each with what it tells. */
export function* contributingNodes<Key extends keyof ViewerContribution>(
  nodes: Nodes,
  key: Key,
  parentId?: string,
): Generator<[AnyNode, NonNullable<ViewerContribution[Key]>]> {
  const type = contributingKinds(key)
  if (type.length === 0) return
  const where = parentId === undefined ? { type } : { type, parentId: parentId as AnyNode['id'] }
  for (const node of queryNodes(nodes, where)) {
    const told = installedContribution(node)?.[key]
    if (told) yield [node, told]
  }
}
