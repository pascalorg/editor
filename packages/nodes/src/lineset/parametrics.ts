import { defaultI18n as i18n, type ParametricDescriptor } from '@pascal-app/core'
import { addLiquidLineBesideSelected } from './actions'
import type { LinesetNode } from './schema'

export const linesetParametrics: ParametricDescriptor<LinesetNode> = {
  actions: [
    {
      label: i18n._({
        id: 'nodes.lineset.addLiquidLineBeside',
        message: 'Add liquid line beside (left)',
      }),
      onClick: (node) => addLiquidLineBesideSelected(node, 'left'),
    },
    {
      label: i18n._({
        id: 'nodes.lineset.addLiquidLineBesideRight',
        message: 'Add liquid line beside (right)',
      }),
      onClick: (node) => addLiquidLineBesideSelected(node, 'right'),
    },
  ],
  groups: [
    {
      label: 'Lines',
      fields: [
        {
          key: 'suctionDiameter',
          kind: 'number',
          unit: 'in',
          min: 0.25 * 0.0254,
          max: 1.5 * 0.0254,
          step: 0.125 * 0.0254,
        },
        {
          key: 'liquidDiameter',
          kind: 'number',
          unit: 'in',
          min: 0.125 * 0.0254,
          max: 0.75 * 0.0254,
          step: 0.125 * 0.0254,
        },
      ],
    },
    {
      label: 'Insulation',
      fields: [
        {
          key: 'insulated',
          kind: 'boolean',
        },
      ],
    },
  ],
}
