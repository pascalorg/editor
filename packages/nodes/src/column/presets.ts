import type { MessageDescriptor } from '@pascal-app/core'
import { COLUMN_PRESETS, ColumnNode, type ColumnPresetId, NEW_COLUMN_SLOTS } from '@pascal-app/core'

export function columnPresetUpdates(id: ColumnPresetId): Partial<ColumnNode> {
  const { label: _label, ...preset } = COLUMN_PRESETS[id]
  return { supportStyle: 'vertical', ...preset }
}

const resetFields = {
  Shape: [
    'style',
    'crossSection',
    'edgeSoftness',
    'shaftCornerRadius',
    'supportStyle',
    'bracePlateEnabled',
  ],
  Size: [
    'height',
    'width',
    'depth',
    'radius',
    'braceWidth',
    'braceDepth',
    'braceBottomSpread',
    'braceTopSpread',
  ],
  Profile: [
    'shaftProfile',
    'shaftTaper',
    'shaftBulge',
    'shaftStartScale',
    'shaftEndScale',
    'shaftSegmentCount',
    'shaftTwistStep',
  ],
  Base: [
    'baseStyle',
    'baseHeight',
    'baseWidthScale',
    'baseDepthScale',
    'baseTierCount',
    'baseStepSpread',
    'basePlinthHeightRatio',
    'baseRoundBandScale',
    'baseNeckScale',
    'baseRoundBandCount',
    'baseRibCount',
    'baseCarvingLevel',
    'basePanelInset',
  ],
  Capital: [
    'capitalStyle',
    'capitalHeight',
    'capitalWidthScale',
    'capitalDepthScale',
    'capitalTierCount',
    'capitalStepSpread',
    'capitalBandCount',
    'voluteSize',
    'voluteCount',
    'leafCount',
    'leafRows',
    'bracketDepth',
    'bracketTierCount',
    'pendantCount',
    'capitalCarvingLevel',
  ],
  'Surface Details': [
    'shaftDetail',
    'fluteCount',
    'fluteDepth',
    'fluteWidth',
    'spiralTwist',
    'spiralRibCount',
    'panelCount',
    'panelInsetDepth',
    'panelShape',
    'latheRingCount',
    'latheRingSpacing',
    'ringCount',
    'ringPlacement',
    'ringThickness',
    'ringSpread',
    'carvingLevel',
    'carvingPlacement',
    'lowerBandEnabled',
    'lowerBandHeight',
    'lowerBandCarvingLevel',
    'dentilCount',
    'beadCount',
  ],
  Materials: ['material', 'materialPreset', 'slots'],
  Transform: ['rotation'],
} as const satisfies Record<string, readonly (keyof ColumnNode)[]>

export type ColumnResetSection = keyof typeof resetFields
export function columnSectionReset(section: ColumnResetSection): Partial<ColumnNode> {
  const defaults = ColumnNode.parse({ slots: { ...NEW_COLUMN_SLOTS } })
  return Object.fromEntries(resetFields[section].map((key) => [key, defaults[key]]))
}

export const COLUMN_PRESET_LABELS: Record<ColumnPresetId, MessageDescriptor> = {
  basicPillar: /* i18n */ { id: 'node.column.preset.basicPillar', message: 'Straight Round' },
  squarePillar: /* i18n */ { id: 'node.column.preset.squarePillar', message: 'Square Block' },
  taperedPillar: /* i18n */ { id: 'node.column.preset.taperedPillar', message: 'Tapered Round' },
  bulgedPillar: /* i18n */ { id: 'node.column.preset.bulgedPillar', message: 'Soft Bulged' },
  hourglassPillar: /* i18n */ { id: 'node.column.preset.hourglassPillar', message: 'Hourglass' },
  aFrameSupport: /* i18n */ { id: 'node.column.preset.aFrameSupport', message: 'A-Frame Support' },
  yFrameSupport: /* i18n */ { id: 'node.column.preset.yFrameSupport', message: 'Y Support' },
  vFrameSupport: /* i18n */ { id: 'node.column.preset.vFrameSupport', message: 'V Support' },
  xBraceSupport: /* i18n */ { id: 'node.column.preset.xBraceSupport', message: 'X Brace' },
  kBraceSupport: /* i18n */ { id: 'node.column.preset.kBraceSupport', message: 'K Brace' },
  singleStrutSupport: /* i18n */ {
    id: 'node.column.preset.singleStrutSupport',
    message: 'Single Strut',
  },
  tripodSupport: /* i18n */ { id: 'node.column.preset.tripodSupport', message: 'Tripod Support' },
  trestleSupport: /* i18n */ { id: 'node.column.preset.trestleSupport', message: 'Trestle Frame' },
  portalFrameSupport: /* i18n */ {
    id: 'node.column.preset.portalFrameSupport',
    message: 'Portal Frame',
  },
  boxFrameSupport: /* i18n */ { id: 'node.column.preset.boxFrameSupport', message: 'Box Frame' },
}

export const COLUMN_PROPORTION_PRESETS = {
  slender: {
    label: /* i18n */ { id: 'node.column.panel.slender', message: 'Slender' },
    height: 3.6,
    width: 0.34,
    baseHeight: 0.18,
    capitalHeight: 0.16,
    baseWidthScale: 1.18,
    capitalWidthScale: 1.16,
    edgeSoftness: 0.02,
  },
  standard: {
    label: /* i18n */ { id: 'node.column.panel.standard', message: 'Standard' },
    height: 2.9,
    width: 0.44,
    baseHeight: 0.22,
    capitalHeight: 0.2,
    baseWidthScale: 1.24,
    capitalWidthScale: 1.22,
    edgeSoftness: 0.025,
  },
  heavy: {
    label: /* i18n */ { id: 'node.column.panel.heavy', message: 'Heavy' },
    height: 3,
    width: 0.58,
    baseHeight: 0.28,
    capitalHeight: 0.26,
    baseWidthScale: 1.34,
    capitalWidthScale: 1.3,
    edgeSoftness: 0.035,
  },
  stout: {
    label: /* i18n */ { id: 'node.column.panel.shortStout', message: 'Short / Stout' },
    height: 2.2,
    width: 0.62,
    baseHeight: 0.3,
    capitalHeight: 0.28,
    baseWidthScale: 1.38,
    capitalWidthScale: 1.34,
    edgeSoftness: 0.04,
  },
} as const

type ColumnProportionPresetId = keyof typeof COLUMN_PROPORTION_PRESETS

function clamp(value: number, min: number, max: number) {
  return Math.min(max, Math.max(min, value))
}

export function proportionUpdates(
  node: ColumnNode,
  presetId: ColumnProportionPresetId,
): Partial<ColumnNode> {
  const preset = COLUMN_PROPORTION_PRESETS[presetId]
  const depth =
    node.crossSection === 'rectangular'
      ? clamp(preset.width * (node.depth / Math.max(node.width, 0.01)), 0.12, 1.6)
      : preset.width
  const shaftCornerRadius = Math.min(node.shaftCornerRadius ?? 0.035, preset.width * 0.18)

  return {
    height: preset.height,
    width: preset.width,
    depth,
    radius: preset.width / 2,
    baseHeight: preset.baseHeight,
    capitalHeight: preset.capitalHeight,
    baseWidthScale: preset.baseWidthScale,
    baseDepthScale: preset.baseWidthScale,
    capitalWidthScale: preset.capitalWidthScale,
    capitalDepthScale: preset.capitalWidthScale,
    edgeSoftness: preset.edgeSoftness,
    shaftCornerRadius,
  }
}

export function shaftProfileUpdates(shaftProfile: ColumnNode['shaftProfile']): Partial<ColumnNode> {
  if (shaftProfile === 'tapered') {
    return {
      shaftProfile,
      shaftTaper: 0.14,
      shaftBulge: 0,
      shaftStartScale: 0.82,
      shaftEndScale: 0.72,
      shaftSegmentCount: 32,
    }
  }

  if (shaftProfile === 'bulged' || shaftProfile === 'baluster') {
    return {
      shaftProfile,
      shaftTaper: 0,
      shaftBulge: 0.12,
      shaftStartScale: 0.68,
      shaftEndScale: 0.68,
      shaftSegmentCount: 32,
    }
  }

  if (shaftProfile === 'hourglass') {
    return {
      shaftProfile,
      shaftTaper: 0,
      shaftBulge: 0.12,
      shaftStartScale: 0.84,
      shaftEndScale: 0.84,
      shaftSegmentCount: 32,
    }
  }

  return {
    shaftProfile,
    shaftTaper: 0,
    shaftBulge: 0,
    shaftStartScale: 0.72,
    shaftEndScale: 0.72,
    shaftSegmentCount: 1,
    shaftTwistStep: 0,
  }
}
