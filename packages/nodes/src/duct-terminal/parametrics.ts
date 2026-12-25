import type { ParametricDescriptor } from '@pascal-app/core'
import { collarActions } from '../shared/collar-actions'
import type { DuctTerminalNode } from './schema'

export const ductTerminalParametrics: ParametricDescriptor<DuctTerminalNode> = {
  target: { actions: collarActions },
  groups: [
    {
      label: 'Terminal',
      fields: [
        {
          key: 'terminalType',
          kind: 'enum',
          options: ['supply-register', 'diffuser', 'return-grille'],
        },
        {
          key: 'mount',
          kind: 'enum',
          options: ['floor', 'ceiling', 'wall'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Face',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.1, max: 1.5, step: 0.05 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.05, max: 1.5, step: 0.05 },
      ],
    },
    {
      label: 'Collar',
      fields: [
        {
          key: 'collarShape',
          kind: 'enum',
          options: ['round', 'rect', 'oval'],
          display: 'segmented',
        },
        {
          key: 'collarDiameter',
          kind: 'number',
          unit: 'in',
          min: 4 * 0.0254,
          max: 20 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.collarShape === 'round',
        },
        {
          key: 'collarWidth',
          kind: 'number',
          unit: 'in',
          min: 4 * 0.0254,
          max: 20 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.collarShape !== 'round',
        },
        {
          key: 'collarHeight',
          kind: 'number',
          unit: 'in',
          min: 3 * 0.0254,
          max: 20 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.collarShape !== 'round',
        },
      ],
    },
    {
      label: 'Placement',
      fields: [{ key: 'position', kind: 'vec3' }],
    },
  ],
}
