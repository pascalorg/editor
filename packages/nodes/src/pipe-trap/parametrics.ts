import type { ParametricDescriptor } from '@pascal-app/core'
import { collarActions } from '../shared/collar-actions'
import { PIPE_MATERIAL_LABELS, PIPE_MATERIALS } from '../shared/pipe-materials'
import type { PipeTrapNode } from './schema'

export const pipeTrapParametrics: ParametricDescriptor<PipeTrapNode> = {
  target: { actions: collarActions },
  groups: [
    {
      label: 'Trap',
      fields: [
        {
          key: 'diameter',
          kind: 'number',
          unit: 'in',
          min: 1.25 * 0.0254,
          max: 4 * 0.0254,
          step: 0.25 * 0.0254,
        },
        {
          key: 'pipeMaterial',
          kind: 'enum',
          options: PIPE_MATERIALS,
          optionLabels: PIPE_MATERIAL_LABELS,
        },
        {
          key: 'armLengthM',
          label: /* i18n */ { id: 'node.pipeTrap.armLength', message: 'Arm length' },
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 4,
          step: 0.05,
        },
      ],
    },
    {
      label: 'Placement',
      fields: [{ key: 'position', kind: 'vec3' }],
    },
  ],
}
