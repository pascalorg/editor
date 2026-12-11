import type { ParametricDescriptor } from '@pascal-app/core'
import { createRoofVentParametricDescriptor } from '../shared/roof-vent-parametrics'
import type { CupolaNode } from './schema'

export const cupolaParametrics: ParametricDescriptor<CupolaNode> =
  createRoofVentParametricDescriptor<CupolaNode>([
    {
      label: 'Style',
      fields: [
        {
          key: 'roofStyle',
          kind: 'enum',
          options: ['dome', 'pyramid'],
          display: 'segmented',
        },
        { key: 'finial', kind: 'boolean', default: true },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05, default: 0.8 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05, default: 0.8 },
        {
          key: 'height',
          kind: 'number',
          unit: 'm',
          min: 0.4,
          max: 1000,
          step: 0.05,
          default: 1.0,
        },
      ],
    },
    {
      label: 'Position',
      fields: [
        { key: 'position', kind: 'vec3' },
        {
          key: 'rotation',
          kind: 'number',
          unit: 'rad',
          min: -Math.PI,
          max: Math.PI,
          step: Math.PI / 180,
          default: 0,
        },
      ],
    },
  ])
