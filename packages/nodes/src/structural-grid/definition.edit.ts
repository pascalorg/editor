import { drawingPointSnapper } from '@pascal-app/editor'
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
  handles: (node) => {
    const snap = drawingPointSnapper(node)
    return (['start', 'end'] as const).map((endpoint) => ({
      kind: 'point',
      field: endpoint,
      endpoint,
      placement: { position: (n) => [n[endpoint][0], 0, n[endpoint][1]] },
      apply: (n, point, _scene, modifiers) => ({
        [endpoint]: snap(
          [point[0], point[2]],
          modifiers?.altKey ?? false,
          n[endpoint === 'start' ? 'end' : 'start'],
        ),
      }),
    }))
  },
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
