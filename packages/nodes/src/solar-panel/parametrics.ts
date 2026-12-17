import {
  formatFixed,
  type MessageDescriptor,
  type ParametricDescriptor,
  type ParamPresetOption,
  SOLAR_PANEL_PRESETS,
  type SolarPanelPresetKey,
} from '@pascal-app/core'
import { LayoutGrid } from 'lucide-react'
import { createElement } from 'react'
import { autoFitSolarPanel, canAutoFitSolarPanel, flipSolarPanelOrientation } from './panel-actions'
import type { SolarPanelNode } from './schema'

const PRESET_OWNED_FIELDS: ReadonlyArray<keyof SolarPanelNode> = [
  'panelWidth',
  'panelHeight',
  'frameThickness',
  'frameDepth',
]

const SOLAR_PANEL_PRESET_LABELS: readonly {
  key: SolarPanelPresetKey
  label: MessageDescriptor
}[] = [
  {
    key: 'residential',
    label: /* i18n */ { id: 'node.solarPanel.preset.residential', message: 'Residential' },
  },
  {
    key: 'residential-large',
    label: /* i18n */ {
      id: 'node.solarPanel.preset.residentialLarge',
      message: 'Residential Large',
    },
  },
  {
    key: 'compact',
    label: /* i18n */ { id: 'node.solarPanel.preset.compact', message: 'Compact' },
  },
  {
    key: 'frameless',
    label: /* i18n */ { id: 'node.solarPanel.preset.frameless', message: 'Frameless' },
  },
]

const SOLAR_PANEL_PRESET_OPTIONS: readonly ParamPresetOption<SolarPanelNode>[] =
  SOLAR_PANEL_PRESET_LABELS.map(({ key, label }) => {
    const dims = SOLAR_PANEL_PRESETS[key]
    return {
      id: key,
      label,
      detail: (i18n) =>
        `${formatFixed(dims.panelWidth, 2, i18n.getLocale())} × ${formatFixed(dims.panelHeight, 2, i18n.getLocale())} m`,
      patch: { panelTypePreset: key, ...dims },
      thumbnail: () => createElement(LayoutGrid, { className: 'h-3.5 w-3.5 shrink-0' }),
    }
  })

export const solarPanelParametrics: ParametricDescriptor<SolarPanelNode> = {
  groups: [
    {
      label: 'Preset',
      fields: [
        {
          key: 'panelTypePreset',
          kind: 'preset',
          presets: SOLAR_PANEL_PRESET_OPTIONS,
        },
      ],
    },
    {
      label: 'Grid',
      fields: [
        { key: 'rows', kind: 'number', min: 1, max: 20, step: 1, default: 2 },
        { key: 'columns', kind: 'number', min: 1, max: 20, step: 1, default: 3 },
        { key: 'gapX', kind: 'number', unit: 'm', min: 0, max: 0.2, step: 0.005, default: 0.02 },
        { key: 'gapY', kind: 'number', unit: 'm', min: 0, max: 0.2, step: 0.005, default: 0.02 },
      ],
    },
    {
      label: 'Panel dimensions',
      fields: [
        {
          key: 'panelWidth',
          kind: 'number',
          unit: 'm',
          min: 0.3,
          max: 1000,
          step: 0.05,
          default: 1.0,
        },
        {
          key: 'panelHeight',
          kind: 'number',
          unit: 'm',
          min: 0.3,
          max: 1000,
          step: 0.05,
          default: 1.65,
        },
        {
          key: 'frameThickness',
          kind: 'number',
          unit: 'm',
          min: 0.005,
          max: 0.1,
          step: 0.005,
          default: 0.04,
        },
        {
          key: 'frameDepth',
          kind: 'number',
          unit: 'm',
          min: 0.005,
          max: 0.1,
          step: 0.005,
          default: 0.04,
        },
      ],
    },
    {
      label: 'Mounting',
      fields: [
        {
          key: 'mountingType',
          kind: 'enum',
          options: ['flush', 'tilted'],
          display: 'segmented',
        },
        {
          key: 'tiltAngle',
          kind: 'number',
          unit: '°',
          min: 0,
          max: 45,
          step: 1,
          default: 15,
          visibleIf: (n) => n.mountingType === 'tilted',
        },
        {
          key: 'standoffHeight',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.3,
          step: 0.005,
          default: 0.05,
        },
      ],
    },
  ],
  derive: (_next, patch) => {
    const out: Partial<SolarPanelNode> = {}
    if (patch.rows !== undefined) out.rows = Math.round(patch.rows)
    if (patch.columns !== undefined) out.columns = Math.round(patch.columns)
    // Editing any preset-owned dimension clears the preset back to custom,
    // unless the patch itself is applying a preset.
    if (!('panelTypePreset' in patch) && PRESET_OWNED_FIELDS.some((field) => field in patch)) {
      out.panelTypePreset = undefined
    }
    return out
  },
  actions: [
    {
      label: 'Auto-fit to roof',
      enabledIf: canAutoFitSolarPanel,
      onClick: autoFitSolarPanel,
    },
    {
      label: 'Portrait / landscape',
      onClick: flipSolarPanelOrientation,
    },
  ],
}
