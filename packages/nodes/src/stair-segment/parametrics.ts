import {
  type AnyNode,
  type ParametricDescriptor,
  planStairFlightHeightEdit,
  type StairSegmentNode,
} from '@pascal-app/core'

import { segmentInspectorPatch, stairSegmentTarget } from './inspector'

export const stairSegmentParametrics: ParametricDescriptor<StairSegmentNode> = {
  partOfParent: true,
  groups: [
    {
      label: 'Type',
      fields: [
        {
          key: 'segmentType',
          kind: 'enum',
          options: ['stair', 'landing'],
          display: 'segmented',
        },
        {
          key: 'attachmentSide',
          kind: 'enum',
          label: 'Attachment',
          options: ['front', 'left', 'right'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.001, step: 0.1 },
        {
          key: 'length',
          kind: 'number',
          unit: 'm',
          min: 0.001,
          step: 0.1,
          visibleIf: (node) => !node.winder,
        },
        {
          key: 'height',
          kind: 'number',
          unit: 'm',
          min: 0.001,
          step: 0.1,
          visibleIf: (node) => node.segmentType === 'stair',
        },
        {
          key: 'stepCount',
          kind: 'number',
          label: 'Steps',
          min: 2,
          step: 1,
          visibleIf: (node) => node.segmentType === 'stair',
        },
      ],
    },
    {
      label: 'Structure',
      fields: [
        { key: 'fillToFloor', kind: 'boolean', label: 'Fill to floor' },
        {
          key: 'thickness',
          kind: 'number',
          unit: 'm',
          min: 0.001,
          step: 0.05,
          visibleIf: (node) => !node.fillToFloor,
        },
      ],
    },
  ],
  derive: (next, { segmentType }, previous, nodes) => {
    if (!segmentType || segmentType === previous?.segmentType) return {}
    const { segmentType: _given, ...rest } =
      segmentInspectorPatch(next, { segmentType }, (nodes ?? {}) as Record<string, AnyNode>) ?? {}
    return rest
  },
  // A height given by hand is the rise its stair now makes; one made a flight takes its stair's.
  reconcile: (previous, next, nodes) =>
    next.segmentType === 'stair' &&
    previous.segmentType === 'stair' &&
    next.height !== previous.height
      ? planStairFlightHeightEdit(
          next,
          next.height,
          nodes as Readonly<Record<string, AnyNode>>,
        ).slice(1)
      : [],
  target: stairSegmentTarget,
}
