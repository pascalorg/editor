import type { ParametricDescriptor } from '@pascal-app/core'
import { createRoofVentParametricDescriptor } from '../shared/roof-vent-parametrics'
import type { EyebrowVentNode } from './schema'

export const eyebrowVentParametrics: ParametricDescriptor<EyebrowVentNode> =
  createRoofVentParametricDescriptor<EyebrowVentNode>([
    {
      label: 'Style',
      fields: [
        {
          key: 'style',
          kind: 'enum',
          options: ['scoop', 'half-round', 'slant-box'],
          display: 'segmented',
        },
        { key: 'louverCount', kind: 'number', min: 0, max: 8, step: 1, default: 3 },
        {
          key: 'backRatio',
          kind: 'number',
          min: 0.15,
          max: 1,
          step: 0.05,
          default: 0.5,
          visibleIf: (n) => n.style === 'slant-box',
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.4, max: 1000, step: 0.05, default: 0.5 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.2, max: 1000, step: 0.05, default: 0.6 },
        {
          key: 'height',
          kind: 'number',
          unit: 'm',
          min: 0.08,
          max: 1000,
          step: 0.02,
          default: 0.3,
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
