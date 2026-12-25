import type { AnyNodeId, ParametricDescriptor, ParamGroup } from '@pascal-app/core'
import { gutterOutletTarget } from '../downspout/outlets'
import type { GutterNode } from './schema'

const groups: ParamGroup<GutterNode>[] = [
  {
    label: 'Profile',
    fields: [
      {
        key: 'profile',
        kind: 'enum',
        options: ['k-style', 'half-round', 'box'],
        display: 'segmented',
      },
    ],
  },
  {
    label: 'Dimensions',
    fields: [
      { key: 'length', kind: 'number', unit: 'm', min: 0.2, max: 1000, step: 0.05 },
      { key: 'size', kind: 'number', unit: 'm', min: 0.05, max: 0.3, step: 0.005 },
      {
        key: 'thickness',
        kind: 'number',
        unit: 'm',
        min: 0.001,
        max: 0.02,
        step: 0.001,
      },
    ],
  },
  {
    label: 'End caps',
    fields: [
      { key: 'endCapLeft', kind: 'boolean' },
      { key: 'endCapRight', kind: 'boolean' },
    ],
  },
  {
    label: 'Hangers',
    fields: [
      {
        key: 'hangerStyle',
        kind: 'enum',
        options: ['strap', 'none'],
        display: 'segmented',
      },
      {
        key: 'hangerSpacing',
        kind: 'number',
        unit: 'm',
        min: 0.2,
        max: 2.0,
        step: 0.05,
        visibleIf: (n) => (n.hangerStyle ?? 'strap') !== 'none',
      },
    ],
  },
]

export const gutterParametrics: ParametricDescriptor<GutterNode> = {
  groups,
  onDeleteCascade: (node) => node.links.map((link) => link.target as AnyNodeId),
  // Every outlet is a row shared with its downspout: edit it, add a downspout, or remove both.
  target: gutterOutletTarget(groups),
}
