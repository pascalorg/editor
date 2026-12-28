import { pathPointHandles } from '@pascal-app/editor'
import type { NodeEditContribution } from '../definition-contributions'
import { nextStructuralGridLabel } from './placement'
import type { StructuralGridNode } from './schema'

export const structuralGridEditContribution: NodeEditContribution<typeof StructuralGridNode> = {
  snapProfile: 'structural',
  drawingSnap: 'segment',
  placement: {
    family: 'draw-along-path',
    options: { ends: 'free', vertical: false, closable: false, single: true },
    create: (node, nodes) => {
      const label = nextStructuralGridLabel(nodes, node.parentId!, node.start, node.end)
      return { node: { ...node, label, name: `Grid ${label}` } }
    },
  },
  handles: (node) => pathPointHandles(node, ['start', 'end']),
  parametrics: {
    groups: [
      {
        label: 'Settings',
        fields: [
          { key: 'label', kind: 'text' },
          { key: 'showStartBubble', kind: 'boolean' },
          { key: 'showEndBubble', kind: 'boolean' },
        ],
      },
    ],
  },
}
