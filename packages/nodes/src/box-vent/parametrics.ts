import type { ParametricDescriptor } from '@pascal-app/core'
import { createRoofVentParametricDescriptor } from '../shared/roof-vent-parametrics'
import type { BoxVentNode } from './schema'

export const boxVentParametrics: ParametricDescriptor<BoxVentNode> =
  createRoofVentParametricDescriptor<BoxVentNode>([
    {
      label: 'Style',
      fields: [
        {
          key: 'style',
          kind: 'enum',
          options: ['box', 'cap', 'dome'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.15, max: 1000, step: 0.01, default: 0.4 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.15, max: 1000, step: 0.01, default: 0.4 },
        {
          key: 'height',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1000,
          step: 0.01,
          default: 0.15,
        },
        {
          key: 'hoodOverhang',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.005,
          default: 0.04,
          visibleIf: (n) => (n.style ?? 'cap') === 'cap' || n.style === 'dome',
          bounds: (n) => ({
            max: n.style === 'dome' ? 0.2 : Math.max(0.02, n.width),
          }),
        },
        {
          key: 'baseInset',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.005,
          default: 0.06,
          visibleIf: (n) => n.style === 'box',
          bounds: (n) => ({
            max: Math.max(0.005, Math.min(n.width, n.depth) / 2 - 0.005),
          }),
        },
        {
          key: 'baseHeight',
          kind: 'number',
          unit: 'm',
          min: 0.005,
          max: 1000,
          step: 0.005,
          default: 0.04,
          visibleIf: (n) => n.style === 'box',
          bounds: (n) => ({
            max: Math.max(0.01, n.height - 0.005),
          }),
        },
        {
          key: 'cornerBevel',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.002,
          default: 0.012,
          visibleIf: (n) => n.style === 'box',
          bounds: (n) => ({
            max: Math.max(0, Math.min(n.width, n.depth) / 2 - (n.baseInset ?? 0.06) - 0.001),
          }),
        },
        {
          key: 'capHeight',
          kind: 'number',
          unit: 'm',
          min: 0.01,
          max: 1000,
          step: 0.005,
          default: 0.07,
          visibleIf: (n) => (n.style ?? 'cap') === 'cap',
          bounds: (n) => ({
            max: Math.max(0.02, n.height - 0.01),
          }),
        },
        {
          key: 'capGap',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.005,
          default: 0,
          visibleIf: (n) => (n.style ?? 'cap') === 'cap',
          bounds: (n) => ({
            max: Math.max(0, n.height - Math.max(0.01, n.capHeight ?? 0.07) - 0.005),
          }),
        },
        {
          key: 'topTaper',
          kind: 'number',
          min: 0,
          max: 1,
          step: 0.05,
          default: 0.4,
          visibleIf: (n) => (n.style ?? 'cap') === 'cap',
        },
        {
          key: 'domeCurvature',
          kind: 'number',
          min: 0.3,
          max: 1.5,
          step: 0.05,
          default: 1.0,
          visibleIf: (n) => n.style === 'dome',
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
