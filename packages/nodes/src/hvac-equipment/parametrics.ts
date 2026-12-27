import type { ParametricDescriptor } from '@pascal-app/core'
import { collarActions } from '../shared/collar-actions'
import type { HvacEquipmentNode } from './schema'

export const hvacEquipmentParametrics: ParametricDescriptor<HvacEquipmentNode> = {
  target: { actions: collarActions },
  groups: [
    {
      label: 'Equipment',
      fields: [
        {
          key: 'equipmentType',
          kind: 'enum',
          options: ['furnace', 'air-handler', 'condenser'],
          display: 'segmented',
        },
      ],
    },
    {
      label: 'Cabinet',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.3, max: 2, step: 0.05 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.3, max: 2, step: 0.05 },
        { key: 'height', kind: 'number', unit: 'm', min: 0.4, max: 2.5, step: 0.05 },
      ],
    },
    {
      label: 'Supply',
      fields: [
        {
          key: 'supplyShape',
          kind: 'enum',
          options: ['round', 'rect', 'oval'],
          display: 'segmented',
          visibleIf: (n) => n.equipmentType !== 'condenser',
        },
        {
          key: 'supplyDiameter',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.supplyShape === 'round',
        },
        {
          key: 'supplyWidth',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.supplyShape !== 'round',
        },
        {
          key: 'supplyHeight',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.supplyShape !== 'round',
        },
      ],
    },
    {
      label: 'Return',
      fields: [
        {
          key: 'returnShape',
          kind: 'enum',
          options: ['round', 'rect', 'oval'],
          display: 'segmented',
          visibleIf: (n) => n.equipmentType !== 'condenser',
        },
        {
          key: 'returnDiameter',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.returnShape === 'round',
        },
        {
          key: 'returnWidth',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.returnShape !== 'round',
        },
        {
          key: 'returnHeight',
          kind: 'number',
          unit: 'in',
          min: 6 * 0.0254,
          max: 30 * 0.0254,
          step: 1 * 0.0254,
          visibleIf: (n) => n.equipmentType !== 'condenser' && n.returnShape !== 'round',
        },
      ],
    },
  ],
}
