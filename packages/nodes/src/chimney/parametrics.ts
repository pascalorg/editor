import type { MessageDescriptor, ParametricDescriptor, ParamPresetOption } from '@pascal-app/core'
import { CHIMNEY_PRESET_KEYS, type ChimneyPresetKey, chimneyPresets } from './presets'
import type { ChimneyNode } from './schema'

const CHIMNEY_STYLE_LABELS: Record<ChimneyPresetKey, MessageDescriptor> = {
  brick: /* i18n */ { id: 'node.chimney.preset.brick', message: 'Brick' },
  modern: /* i18n */ { id: 'node.chimney.preset.modern', message: 'Modern' },
  round: /* i18n */ { id: 'node.chimney.preset.round', message: 'Round' },
}

const CHIMNEY_PRESET_OPTIONS: readonly ParamPresetOption<ChimneyNode>[] = CHIMNEY_PRESET_KEYS.map(
  (key) => ({
    id: key,
    label: CHIMNEY_STYLE_LABELS[key],
    patch: chimneyPresets[key],
  }),
)

export const chimneyParametrics: ParametricDescriptor<ChimneyNode> = {
  derive: (next, patch) => {
    if ('capShape' in patch) {
      return { cap: next.capShape !== 'none' }
    }
    if ('cap' in patch && !next.cap && next.capShape !== 'none') {
      return { capShape: 'none' }
    }
    return {}
  },
  groups: [
    {
      label: 'Style',
      fields: [
        {
          key: 'stylePreset',
          kind: 'preset',
          presets: CHIMNEY_PRESET_OPTIONS,
        },
      ],
    },
    {
      label: 'Footprint',
      fields: [
        {
          key: 'bodyShape',
          kind: 'enum',
          options: ['square', 'round'],
          display: 'segmented',
        },
        { key: 'width', kind: 'number', unit: 'm', min: 0.2, max: 1000, step: 0.05, default: 0.6 },
        {
          key: 'depth',
          kind: 'number',
          unit: 'm',
          min: 0.2,
          max: 1000,
          step: 0.05,
          default: 0.6,
          visibleIf: (n) => (n.bodyShape ?? 'square') !== 'round',
        },
        {
          key: 'bodyHollowDepth',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 3,
          step: 0.05,
          default: 0.6,
        },
        {
          key: 'bodyHollowMargin',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.3,
          step: 0.005,
          default: 0.08,
        },
        {
          key: 'cornerBevel',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.005,
          default: 0,
          visibleIf: (n) => (n.bodyShape ?? 'square') !== 'round',
          bounds: (n) => ({ max: Math.max(0, Math.min(n.width, n.depth) / 2 - 0.005) }),
        },
      ],
    },
    {
      label: 'Height',
      fields: [
        {
          key: 'heightAboveRidge',
          kind: 'number',
          unit: 'm',
          min: 0.1,
          max: 1000,
          step: 0.01,
          default: 1.0,
        },
        {
          key: 'cutoutOffset',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.5,
          step: 0.005,
          default: 0,
        },
      ],
    },
    {
      label: 'Cap',
      fields: [
        {
          key: 'capShape',
          kind: 'enum',
          options: ['none', 'sloped', 'flat', 'stepped'],
          display: 'segmented',
        },
        {
          key: 'capOverhang',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.2,
          step: 0.005,
          default: 0.04,
          visibleIf: (n) => (n.capShape ?? 'sloped') !== 'none',
        },
        {
          key: 'capThickness',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.3,
          step: 0.005,
          default: 0.08,
          visibleIf: (n) => (n.capShape ?? 'sloped') !== 'none',
        },
      ],
    },
    {
      label: 'Flues',
      fields: [
        { key: 'flueCount', kind: 'number', min: 0, max: 4, step: 1, default: 1 },
        {
          key: 'flueShape',
          kind: 'enum',
          options: ['round', 'square'],
          display: 'segmented',
          visibleIf: (n) => (n.flueCount ?? 1) > 0,
        },
        {
          key: 'flueDiameter',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1000,
          step: 0.01,
          default: 0.22,
          visibleIf: (n) => (n.flueCount ?? 1) > 0,
          bounds: (n) => ({ max: Math.max(0.4, n.width) }),
        },
        {
          key: 'flueHeight',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1.5,
          step: 0.01,
          default: 0.3,
          visibleIf: (n) => (n.flueCount ?? 1) > 0,
        },
        {
          key: 'flueSpacing',
          kind: 'number',
          min: 0,
          max: 1,
          step: 0.05,
          default: 1,
          visibleIf: (n) => (n.flueCount ?? 1) > 1,
        },
        {
          key: 'flueWallThickness',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 1000,
          step: 0.005,
          default: 0.02,
          visibleIf: (n) => (n.flueCount ?? 1) > 0,
          bounds: (n) => ({ max: Math.max(0.1, (n.flueDiameter ?? 0.22) / 2 - 0.01) }),
        },
      ],
    },
    {
      label: 'Shoulder',
      defaultExpanded: false,
      fields: [
        {
          key: 'shoulderStyle',
          kind: 'enum',
          options: ['none', 'tapered', 'corbeled'],
          display: 'segmented',
        },
        {
          key: 'shoulderHeight',
          kind: 'number',
          unit: 'm',
          min: 0.1,
          max: 3,
          step: 0.05,
          default: 0.5,
          visibleIf: (n) => (n.shoulderStyle ?? 'none') !== 'none',
        },
        {
          key: 'shoulderExtent',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.5,
          step: 0.01,
          default: 0.1,
          visibleIf: (n) => (n.shoulderStyle ?? 'none') !== 'none',
        },
      ],
    },
    {
      label: 'Bands',
      defaultExpanded: false,
      fields: [
        {
          key: 'bandStyle',
          kind: 'enum',
          options: ['none', 'single', 'double'],
          display: 'segmented',
        },
        {
          key: 'bandHeight',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 0.4,
          step: 0.01,
          default: 0.1,
          visibleIf: (n) => (n.bandStyle ?? 'none') !== 'none',
        },
        {
          key: 'bandExtent',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 0.2,
          step: 0.005,
          default: 0.04,
          visibleIf: (n) => (n.bandStyle ?? 'none') !== 'none',
        },
        {
          key: 'bandOffset',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 3,
          step: 0.05,
          default: 0.4,
          visibleIf: (n) => (n.bandStyle ?? 'none') !== 'none',
        },
      ],
    },
    {
      label: 'Cricket',
      defaultExpanded: false,
      fields: [
        {
          key: 'cricketStyle',
          kind: 'enum',
          options: ['none', 'simple'],
          display: 'segmented',
          visibleIf: (n) => (n.bodyShape ?? 'square') !== 'round',
        },
        {
          key: 'cricketSide',
          kind: 'enum',
          options: ['front', 'back'],
          display: 'segmented',
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.cricketStyle ?? 'none') !== 'none',
        },
        {
          key: 'cricketLength',
          kind: 'number',
          unit: 'm',
          min: 0.1,
          max: 2,
          step: 0.05,
          default: 0.6,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.cricketStyle ?? 'none') !== 'none',
        },
        {
          key: 'cricketHeight',
          kind: 'number',
          unit: 'm',
          min: 0.05,
          max: 1.5,
          step: 0.05,
          default: 0.4,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.cricketStyle ?? 'none') !== 'none',
        },
      ],
    },
    {
      label: 'Panels',
      defaultExpanded: false,
      fields: [
        {
          key: 'panelStyle',
          kind: 'enum',
          options: ['none', 'rectangular'],
          display: 'segmented',
          visibleIf: (n) => (n.bodyShape ?? 'square') !== 'round',
        },
        {
          key: 'panelDepth',
          kind: 'number',
          unit: 'm',
          min: 0.005,
          max: 0.15,
          step: 0.005,
          default: 0.03,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.panelStyle ?? 'none') !== 'none',
        },
        {
          key: 'panelHeight',
          kind: 'number',
          unit: 'm',
          min: 0.1,
          max: 3,
          step: 0.05,
          default: 0.8,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.panelStyle ?? 'none') !== 'none',
        },
        {
          key: 'panelOffsetTop',
          kind: 'number',
          unit: 'm',
          min: 0,
          max: 2,
          step: 0.05,
          default: 0.15,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.panelStyle ?? 'none') !== 'none',
        },
        {
          key: 'panelMargin',
          kind: 'number',
          unit: 'm',
          min: 0.02,
          max: 1000,
          step: 0.01,
          default: 0.1,
          visibleIf: (n) =>
            (n.bodyShape ?? 'square') !== 'round' && (n.panelStyle ?? 'none') !== 'none',
          bounds: (n) => ({ max: Math.max(0.5, n.width / 2 - 0.05) }),
        },
      ],
    },
  ],
}
