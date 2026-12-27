import type { ParametricDescriptor } from '@pascal-app/core'
import { findAutomaticRunEndCapIds } from '../shared/automatic-run-end-cap'
import { fittingDeletionPlansForRun } from '../shared/fitting-deletion-cleanup'
import { PIPE_MATERIAL_LABELS, PIPE_MATERIALS } from '../shared/pipe-materials'
import type { PipeSegmentNode } from './schema'

export const pipeSegmentParametrics: ParametricDescriptor<PipeSegmentNode> = {
  derive: (next) =>
    next.autoHangers
      ? {
          hangerStyle: next.hangerStyle ?? 'single',
          hangerSpacing: next.hangerSpacing ?? 1.5,
          hangerMaxReach: next.hangerMaxReach ?? 2,
        }
      : {},
  onDelete: (pipe, nodes, _pendingDeleteIds, requestedDeleteIds) =>
    fittingDeletionPlansForRun(pipe, nodes, requestedDeleteIds, true).flatMap(
      (plan) => plan.updates,
    ),
  onDeleteCascade: (pipe, nodes, _pendingDeleteIds, requestedDeleteIds) => {
    const plans = fittingDeletionPlansForRun(pipe, nodes, requestedDeleteIds, false)
    const absorbed = plans.some((plan) => plan.cascadeDeleteIds.includes(pipe.id))
    return [
      ...(absorbed ? [] : findAutomaticRunEndCapIds(pipe.id, nodes, 'pipe-fitting')),
      ...plans.flatMap((plan) =>
        plan.deleteFitting ? [plan.fittingId, ...plan.cascadeDeleteIds] : [],
      ),
    ]
  },
  trailingSection: () => import('./grade-inspector'),
  groups: [
    {
      label: 'Hangers',
      fields: [
        { key: 'autoHangers', label: 'Auto hangers', kind: 'boolean' },
        {
          key: 'hangerStyle',
          label: 'Hanger lines',
          kind: 'enum',
          options: ['single', 'double'],
          display: 'segmented',
          visibleIf: (n) => !!n.autoHangers,
        },
        {
          key: 'hangerSpacing',
          label: 'Spacing',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1000,
          step: 0.1,
          visibleIf: (n) => !!n.autoHangers,
        },
        {
          key: 'hangerMaxReach',
          label: 'Maximum reach',
          kind: 'number',
          unit: 'm',
          min: 0.01,
          max: 1000,
          step: 0.1,
          visibleIf: (n) => !!n.autoHangers,
        },
      ],
    },
    {
      label: 'Drainage',
      fields: [
        {
          key: 'system',
          kind: 'enum',
          options: ['waste', 'vent'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Construction',
      fields: [
        {
          key: 'pipeMaterial',
          kind: 'enum',
          options: PIPE_MATERIALS,
          optionLabels: PIPE_MATERIAL_LABELS,
        },
      ],
    },
  ],
}
