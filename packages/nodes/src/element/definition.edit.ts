import type { AnyNodeId, ClassElementNode, ElementNode, ElementTypeNode } from '@pascal-app/core'
import type { NodeEditContribution } from '../definition-contributions'
import { elementPaint } from './paint'
import { elementHandles, elementParametrics } from './target'

type ElementEdit = NodeEditContribution<typeof ElementNode | typeof ClassElementNode>
export const elementEditContribution: ElementEdit = {
  capabilities: { paint: elementPaint },
  snapProfile: 'item',
  placement: {
    family: 'place-on-surface',
    options: {
      surfaces: ['floor', 'roof', 'wall', 'ceiling', 'item'],
      pose: 'normal',
      parent: 'level',
    },
  },
  drafting: { surfaceQuery: true },
  // The same editors also accept general occurrences under activated class slugs.
  parametrics: elementParametrics as ElementEdit['parametrics'],
  handles: elementHandles as ElementEdit['handles'],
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
