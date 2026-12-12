import {
  type MessageDescriptor,
  type ParametricDescriptor,
  type ParamPresetOption,
  SKYLIGHT_TYPE_ORDER,
  SKYLIGHT_TYPE_PRESETS,
  type SkylightType,
} from '@pascal-app/core'
import type { SkylightNode } from './schema'

const SKYLIGHT_TYPE_LABELS: Record<SkylightType, MessageDescriptor> = {
  flat: /* i18n */ { id: 'node.skylight.type.flat', message: 'Flat roof skylight' },
  'walk-on': /* i18n */ { id: 'node.skylight.type.walkOn', message: 'Walk-on rooflight' },
  lantern: /* i18n */ { id: 'node.skylight.type.lantern', message: 'Roof lantern' },
  opening: /* i18n */ { id: 'node.skylight.type.opening', message: 'Opening skylight' },
  sliding: /* i18n */ { id: 'node.skylight.type.sliding', message: 'Sliding skylight' },
}

const SKYLIGHT_TYPE_OPTIONS: readonly ParamPresetOption<SkylightNode>[] = SKYLIGHT_TYPE_ORDER.map(
  (skylightType) => {
    const { label: _label, ...presetFields } = SKYLIGHT_TYPE_PRESETS[skylightType]
    return {
      id: skylightType,
      label: SKYLIGHT_TYPE_LABELS[skylightType],
      patch: { skylightType, ...presetFields },
    }
  },
)

export const skylightParametrics: ParametricDescriptor<SkylightNode> = {
  groups: [
    {
      label: 'Type',
      fields: [
        {
          key: 'skylightType',
          kind: 'preset',
          match: 'key',
          presets: SKYLIGHT_TYPE_OPTIONS,
        },
        {
          key: 'glassThickness',
          kind: 'number',
          unit: 'm',
          min: 0.002,
          max: 0.05,
          step: 0.001,
          default: 0.012,
        },
        {
          key: 'lanternHeight',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1.0,
          step: 0.01,
          default: 0.25,
          visibleIf: (n) => n.skylightType === 'lantern',
        },
        {
          key: 'lanternTopScale',
          kind: 'number',
          min: 0,
          max: 0.95,
          step: 0.05,
          default: 0.25,
          visibleIf: (n) => n.skylightType === 'lantern',
        },
        {
          key: 'operationState',
          kind: 'number',
          min: 0,
          max: 1,
          step: 0.01,
          default: 0,
          visibleIf: (n) => n.skylightType === 'opening' || n.skylightType === 'sliding',
        },
        {
          key: 'openingAngle',
          kind: 'number',
          unit: 'rad',
          min: 0,
          max: (80 * Math.PI) / 180,
          step: Math.PI / 180,
          default: Math.PI / 10,
          visibleIf: (n) => n.skylightType === 'opening',
        },
        {
          key: 'openingSide',
          kind: 'enum',
          options: ['top', 'bottom', 'left', 'right'],
          display: 'segmented',
          visibleIf: (n) => n.skylightType === 'opening',
        },
        {
          key: 'motorHousing',
          kind: 'boolean',
          default: false,
          visibleIf: (n) => n.skylightType === 'opening',
        },
        {
          key: 'motorHousingSize',
          kind: 'number',
          unit: 'm',
          min: 0.03,
          max: 0.2,
          step: 0.005,
          default: 0.08,
          visibleIf: (n) => n.skylightType === 'opening' && Boolean(n.motorHousing),
        },
        {
          key: 'slideDirection',
          kind: 'enum',
          options: ['z', 'x'],
          display: 'segmented',
          visibleIf: (n) => n.skylightType === 'sliding',
        },
        {
          key: 'trackWidth',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.12,
          step: 0.005,
          default: 0.045,
          visibleIf: (n) => n.skylightType === 'sliding',
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05, default: 0.9 },
        { key: 'height', kind: 'number', unit: 'm', min: 0.3, max: 1000, step: 0.05, default: 1.2 },
      ],
    },
    {
      label: 'Frame',
      fields: [
        {
          key: 'frameThickness',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.2,
          step: 0.005,
          default: 0.055,
        },
        {
          key: 'frameDepth',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.3,
          step: 0.005,
          default: 0.08,
        },
        {
          key: 'cutoutOffset',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.2,
          step: 0.005,
          default: 0,
        },
      ],
    },
    {
      label: 'Curb',
      fields: [
        { key: 'curb', kind: 'boolean', default: true },
        {
          key: 'curbHeight',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.3,
          step: 0.005,
          default: 0.08,
          visibleIf: (n) => n.curb === true,
        },
      ],
    },
  ],
}
