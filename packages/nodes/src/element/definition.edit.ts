import type { AnyNodeId, ClassElementNode, ElementNode, ElementTypeNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { elementPaint } from './paint'
import { elementHandles, elementParametrics } from './target'

export const elementEditContribution: NodeEditContribution<
  typeof ElementNode | typeof ClassElementNode
> = {
  capabilities: { paint: elementPaint },
  parametrics: elementParametrics,
  handles: elementHandles,
  // The plan footprint reads the type (and part types) for dimensions and the host for its frame.
  floorplanDependencies: (node, nodes) => {
    const type = node.typeId ? nodes[node.typeId] : undefined
    const partTypes =
      type?.type === 'element-type'
        ? (type.parts ?? []).flatMap((part) => (part.typeId ? [part.typeId] : []))
        : []
    return [
      ...(node.typeId ? [node.typeId] : []),
      ...partTypes,
      ...(node.parentId && node.parentId !== node.containedIn ? [node.parentId] : []),
    ] as AnyNodeId[]
  },
}
export const elementTypeEditContribution: NodeEditContribution<typeof ElementTypeNode> = {}
