import type { ParametricDescriptor } from '@pascal-app/core'
import { createRoofVentParametricDescriptor } from '../shared/roof-vent-parametrics'
import type { TurbineVentNode } from './schema'

export const turbineVentParametrics: ParametricDescriptor<TurbineVentNode> =
  createRoofVentParametricDescriptor<TurbineVentNode>([
    {
      label: 'Style',
      fields: [
        {
          key: 'style',
          kind: 'enum',
          options: ['globe', 'cylinder'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        {
          key: 'diameter',
          kind: 'number',
          unit: 'm',
          min: 0.15,
          max: 1000,
          step: 0.01,
          default: 0.32,
        },
        {
          key: 'height',
          kind: 'number',
          unit: 'm',
          min: 0.2,
          max: 1000,
          step: 0.01,
          default: 0.42,
        },
        {
          key: 'neckHeight',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 1000,
          step: 0.01,
          default: 0.09,
          bounds: (n) => ({ max: Math.max(0.04, n.height * 0.5) }),
        },
        { key: 'vaneCount', kind: 'number', min: 6, max: 36, step: 1, default: 20 },
      ],
    },
    {
      label: 'Motion',
      fields: [
        {
          key: 'spinSpeed',
          kind: 'number',
          unit: 'rad/s',
          min: 0,
          max: 4,
          step: 0.1,
          default: 0,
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
