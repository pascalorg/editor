import {
  type AnyNode,
  type AnyNodeId,
  ceilingBuildUpThickness,
  ceilingRoomTop,
  formatAreaLabel,
  formatLinearMeasurement,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  resolveCeilingHeight,
} from '@pascal-app/core'
import { editedLayers, LAYERS, layerFieldValue, layerSetFields } from '../shared/build-up-fields'
import { formatLayerDepth } from '../shared/layer-thickness'
import { ringArea, surfaceHoleActions, surfaceHoleField } from '../shared/surface-holes'
import { CEILING_PANEL_MIN_HEIGHT, ceilingHeightRange, clampCeilingHeight } from './height-bounds'
import {
  ceilingBuildUpPresetOptions,
  ceilingBuildUpPresetPatch,
  ceilingBuildUpPresetValue,
} from './panel-model'
import type { CeilingNode } from './schema'

type Nodes = Record<AnyNodeId, AnyNode>

const HEIGHTS: Record<'metric' | 'imperial', { height: number; label: ParamText }[]> = {
  // Imperial stores exact meters for 8'0" / 8'6" / 9'0".
  imperial: [
    {
      height: 2.4384,
      label: /* i18n */ { id: 'node.ceiling.panel.low80', message: 'Low (8\'0")' },
    },
    {
      height: 2.5908,
      label: /* i18n */ { id: 'node.ceiling.panel.standard86', message: 'Standard (8\'6")' },
    },
    {
      height: 2.7432,
      label: /* i18n */ { id: 'node.ceiling.panel.high90', message: 'High (9\'0")' },
    },
  ],
  metric: [
    { height: 2.4, label: /* i18n */ { id: 'node.ceiling.panel.low24m', message: 'Low (2.4m)' } },
    {
      height: 2.5,
      label: /* i18n */ { id: 'node.ceiling.panel.standard25m', message: 'Standard (2.5m)' },
    },
    { height: 3, label: /* i18n */ { id: 'node.ceiling.panel.high30m', message: 'High (3.0m)' } },
  ],
}

/**
 * The stored fields an inspector edit writes. A height is held under the storey plane and any slab
 * from the level above, and above grade; a ceiling without one follows the top of its level.
 */
export function ceilingInspectorPatch(
  ceiling: CeilingNode,
  patch: ParamValues,
  { sceneApi, display }: Pick<ParametricTargetContext, 'sceneApi' | 'display'>,
): Partial<CeilingNode> | null {
  const nodes = sceneApi.nodes() as Nodes
  if ('height' in patch)
    return {
      height: clampCeilingHeight(
        Number(patch.height),
        ceilingHeightRange(ceiling, nodes, CEILING_PANEL_MIN_HEIGHT),
      ),
    }
  if ('top' in patch) {
    if ((patch.top === 'custom') === (ceiling.height != null)) return null
    if (patch.top !== 'custom') return { height: undefined }
    // Starts from where it is, so the surface does not jump as it leaves the level's top.
    const { max } = ceilingHeightRange(ceiling, nodes, CEILING_PANEL_MIN_HEIGHT)
    return { height: Math.min(resolveCeilingHeight(ceiling, nodes), max) }
  }
  if ('layersPreset' in patch) return ceilingBuildUpPresetPatch(String(patch.layersPreset))
  const buildUp = editedLayers(LAYERS.ceiling, ceiling.buildUp, patch, { display })
  return buildUp ? { buildUp } : null
}

function heightFields(
  ceiling: CeilingNode,
  { sceneApi, display }: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const nodes = sceneApi.nodes() as Nodes
  const unit = display?.unit ?? 'metric'
  const { min, max } = ceilingHeightRange(ceiling, nodes, CEILING_PANEL_MIN_HEIGHT)
  const length = (value: number) => formatLinearMeasurement(value, unit, display?.metricNotation)
  const given = ceilingRoomTop(ceiling, nodes)
  if (given !== undefined)
    return [
      {
        key: 'roomTop',
        kind: 'text',
        readOnly: true,
        label: /* i18n */ { id: 'node.ceiling.panel.height', message: 'Height' },
        hint: /* i18n */ {
          id: 'node.ceiling.panel.setByRoom',
          message: 'Set by the height of the room below it',
        },
      },
    ]
  const follows = ceiling.height == null
  return [
    {
      key: 'top',
      kind: 'enum',
      display: 'segmented',
      options: ['level', 'custom'],
      optionLabels: {
        level: /* i18n */ { id: 'node.ceiling.panel.followsLevel', message: 'Follows level' },
        custom: /* i18n */ { id: 'node.ceiling.panel.customHeight', message: 'Custom height' },
      },
      ...(follows
        ? {
            hint: /* i18n */ {
              id: 'node.panel.currently',
              message: 'Currently {value}',
              values: { value: length(resolveCeilingHeight(ceiling, nodes)) },
            },
          }
        : {}),
    },
    ...(follows
      ? []
      : [
          {
            key: 'height',
            kind: 'number',
            unit: 'm',
            min: Math.min(min, ceiling.height!),
            max: Math.max(ceiling.height!, Math.min(1000, max)),
            step: 0.01,
            precision: 3,
          } as const,
        ]),
    {
      key: 'heightPreset',
      kind: 'preset',
      label: /* i18n */ { id: 'node.ceiling.panel.height', message: 'Height' },
      // Picking one on a ceiling that follows its level gives it that height.
      presets: HEIGHTS[unit].map(({ height, label }) => ({
        id: String(height),
        label,
        patch: { height },
        ...(height > max
          ? {
              unavailable: /* i18n */ {
                id: 'node.ceiling.panel.tallerThanLevel',
                message:
                  'Taller than this level ({available} available). Raise the level height first.',
                values: { available: length(max) },
              },
            }
          : {}),
      })),
      ...(Number.isFinite(max)
        ? {
            hint: /* i18n */ {
              id: 'node.ceiling.panel.limitedByLevel',
              message:
                'Limited by the level to {height} — raise the level height for a taller ceiling.',
              values: { height: length(max) },
            },
          }
        : {}),
    },
  ]
}

function layerFields(
  ceiling: CeilingNode,
  context: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const options = ceilingBuildUpPresetOptions(ceilingBuildUpPresetValue(ceiling.buildUp))
  return [
    {
      key: 'layersPreset',
      kind: 'enum',
      label: /* i18n */ { id: 'node.ceiling.buildUpSection.preset', message: 'Preset' },
      options: options.map((option) => option.value),
      optionLabels: Object.fromEntries(options.map((option) => [option.value, option.label])),
    },
    ...(ceiling.buildUp
      ? [
          ...layerSetFields(LAYERS.ceiling, ceiling.buildUp, context),
          {
            key: 'layersThickness',
            kind: 'text',
            readOnly: true,
            label: /* i18n */ {
              id: 'node.ceiling.buildUpSection.thickness',
              message: 'Thickness',
            },
            hint: /* i18n */ {
              id: 'node.ceiling.buildUpSection.theHeightIsTheFinishedUnderside',
              message: 'The height is the finished underside; the layers rise from it.',
            },
          } as const,
        ]
      : []),
  ]
}

function ceilingGroups(
  ceiling: CeilingNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  return [
    { label: 'Height', fields: heightFields(ceiling, context) },
    { label: 'Layers', fields: layerFields(ceiling, context) },
    {
      label: 'Info',
      fields: [
        {
          key: 'area',
          kind: 'text',
          readOnly: true,
          label: /* i18n */ { id: 'node.ceiling.panel.area', message: 'Area' },
        },
      ],
    },
    { label: 'Holes', fields: [surfaceHoleField(ceiling, context)] },
  ]
}

export const ceilingParametrics: ParametricDescriptor<CeilingNode> = {
  // The field several ceilings share; one ceiling shows the `target` rows.
  groups: [
    {
      label: 'Dimensions',
      fields: [{ key: 'height', kind: 'number', unit: 'm', min: 0.1, max: 1000, step: 0.05 }],
    },
  ],
  target: {
    groups: ceilingGroups,
    value: (ceiling, key, { sceneApi, display }) => {
      const unit = display?.unit ?? 'metric'
      switch (key) {
        case 'roomTop':
          return formatLinearMeasurement(
            resolveCeilingHeight(ceiling, sceneApi.nodes() as Nodes),
            unit,
            display?.metricNotation,
          )
        case 'top':
          return ceiling.height == null ? 'level' : 'custom'
        case 'heightPreset': {
          const preset = HEIGHTS[unit].find(
            (entry) => Math.abs(entry.height - (ceiling.height ?? Number.NaN)) < 1e-6,
          )
          return preset ? String(preset.height) : null
        }
        case 'layersPreset':
          return ceilingBuildUpPresetValue(ceiling.buildUp)
        case 'layersThickness':
          return ceiling.buildUp
            ? formatLayerDepth(ceilingBuildUpThickness(ceiling.buildUp), unit)
            : ''
        case 'area':
          return formatAreaLabel(ringArea(ceiling.polygon), unit, 2)
        default:
          return (
            layerFieldValue(LAYERS.ceiling, ceiling.buildUp, key, { display }) ??
            (ceiling as Record<string, unknown>)[key]
          )
      }
    },
    preview: ceilingInspectorPatch,
    commit: (ceiling, patch, context) => {
      const data = ceilingInspectorPatch(ceiling, patch, context)
      if (data) context.sceneApi.update(ceiling.id as AnyNodeId, data as Partial<AnyNode>)
    },
    actions: (ceiling, { sceneApi }) =>
      surfaceHoleActions(ceiling).map((action) => ({
        label: action.label,
        onClick: (node) => action.run({ node: node as AnyNode, sceneApi }),
      })),
  },
}
