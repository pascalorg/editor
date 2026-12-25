import type { ParametricDescriptor } from '@pascal-app/core'
import type { LiquidLineNode } from './schema'

export const liquidLineParametrics: ParametricDescriptor<LiquidLineNode> = {
  groups: [
    {
      label: 'Line',
      fields: [
        {
          key: 'diameter',
          kind: 'number',
          unit: 'in',
          min: 0.125 * 0.0254,
          max: 0.75 * 0.0254,
          step: 0.125 * 0.0254,
        },
      ],
    },
  ],
}
