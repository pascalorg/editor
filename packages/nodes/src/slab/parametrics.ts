import {
  type AnyNode,
  type AnyNodeId,
  formatAreaLabel,
  formatLinearMeasurement,
  MIN_SLAB_THICKNESS,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamPresetOption,
  type ParamText,
  type ParamValues,
} from '@pascal-app/core'

import { ringArea, surfaceHoleActions, surfaceHoleField } from '../shared/surface-holes'
import {
  applySlabAnchorElevationChange,
  applySlabElevationPreset,
  applySlabRecessDepthChange,
  applySlabThicknessChange,
  applySlabTopChange,
  clampSlabElevation,
  getSlabAnchorElevation,
  getSlabBaseElevation,
  getSlabRecessDepth,
  slabElevationUpperBound,
} from './elevation-limit'
import type { SlabNode } from './schema'
import { SlabScriptRow } from './script-row'

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>

/** The rows reach the 20 m storey cap; the walls on the slab's level bound them further. */
const MIN_ELEVATION = -3
const MAX_ELEVATION = 20

const PRESETS: Record<'metric' | 'imperial', { depth: number; label: ParamText }[]> = {
  // Imperial stores exact meters for whole-inch offsets.
  imperial: [
    {
      depth: -0.1524,
      label: /* i18n */ { id: 'node.slab.panel.sunken6', message: 'Sunken (6")' },
    },
    { depth: 0.0254, label: /* i18n */ { id: 'node.slab.panel.thin1', message: 'Thin (1")' } },
    {
      depth: 0.0508,
      label: /* i18n */ { id: 'node.slab.panel.standard2', message: 'Standard (2")' },
    },
    { depth: 0.1524, label: /* i18n */ { id: 'node.slab.panel.thick6', message: 'Thick (6")' } },
  ],
  metric: [
    {
      depth: -0.15,
      label: /* i18n */ { id: 'node.slab.panel.sunken15cm', message: 'Sunken (15cm)' },
    },
    { depth: 0.02, label: /* i18n */ { id: 'node.slab.panel.thin2cm', message: 'Thin (2cm)' } },
    {
      depth: 0.05,
      label: /* i18n */ { id: 'node.slab.panel.standard5cm', message: 'Standard (5cm)' },
    },
    { depth: 0.15, label: /* i18n */ { id: 'node.slab.panel.thick15cm', message: 'Thick (15cm)' } },
  ],
}

const presetId = (depth: number) => String(depth)

/** The stored fields an inspector edit writes, held under the walls of the slab's level. */
export function slabInspectorPatch(
  slab: SlabNode,
  patch: ParamValues,
  nodes: Nodes,
): Partial<SlabNode> | null {
  const topUnderWalls = (top: number) => clampSlabElevation(nodes, slab, top).elevation
  if ('elevation' in patch) return applySlabTopChange(slab, topUnderWalls(Number(patch.elevation)))
  if ('anchor' in patch) {
    const moved = applySlabAnchorElevationChange(slab, Number(patch.anchor))
    const requested = moved.elevation ?? slab.elevation
    const elevation = topUnderWalls(requested)
    if (!slab.recessed) return applySlabAnchorElevationChange(slab, elevation - slab.thickness)
    return {
      ...moved,
      elevation,
      recessedRimElevation:
        (moved.recessedRimElevation ?? Number(patch.anchor)) + elevation - requested,
    }
  }
  if ('depth' in patch) return applySlabRecessDepthChange(slab, Number(patch.depth))
  if ('thickness' in patch) {
    const base = getSlabBaseElevation(slab)
    const { elevation } = applySlabThicknessChange(slab, Number(patch.thickness))
    return applySlabThicknessChange(slab, topUnderWalls(elevation) - base)
  }
  if ('foundation' in patch)
    return { fillToTerrain: patch.foundation === 'terrain' ? true : undefined }
  if ('preset' in patch) {
    const requested = applySlabElevationPreset(slab, Number(patch.preset))
    if (requested.recessed) return requested
    const anchor = getSlabAnchorElevation(slab)
    const elevation = topUnderWalls(requested.elevation ?? slab.elevation)
    const thickness = Math.max(MIN_SLAB_THICKNESS, elevation - anchor)
    return { ...requested, elevation: anchor + thickness, thickness }
  }
  return null
}

function activePreset(slab: SlabNode, unit: 'metric' | 'imperial'): string | null {
  const depth = slab.recessed ? -getSlabRecessDepth(slab) : slab.thickness
  const preset = PRESETS[unit].find((entry) => Math.abs(entry.depth - depth) < 1e-6)
  return preset ? presetId(preset.depth) : null
}

function elevationFields(
  slab: SlabNode,
  { sceneApi, display }: ParametricTargetContext,
): ParamField<ParamValues>[] {
  const bound = slabElevationUpperBound(sceneApi.nodes() as Nodes, slab)
  const anchor = getSlabAnchorElevation(slab)
  // A slab already past its bound keeps its place until it is edited.
  const upTo = (limit: number, current: number) => Math.max(current, Math.min(MAX_ELEVATION, limit))
  const length = { kind: 'number', unit: 'm', step: 0.01 } as const
  const unit = display?.unit ?? 'metric'
  const presets = PRESETS[unit].map(
    ({ depth, label }): ParamPresetOption<ParamValues> => ({
      id: presetId(depth),
      label,
      patch: { preset: depth },
      ...(anchor + depth > bound + 1e-6 && depth > 0
        ? {
            unavailable: /* i18n */ {
              id: 'node.ceiling.panel.tallerThanLevel',
              message:
                'Taller than this level ({available} available). Raise the level height first.',
              values: {
                available: formatLinearMeasurement(
                  Math.max(0, bound - anchor),
                  unit,
                  display?.metricNotation,
                ),
              },
            },
          }
        : {}),
    }),
  )
  return [
    {
      ...length,
      key: 'elevation',
      label: slab.recessed
        ? /* i18n */ { id: 'node.slab.panel.floor', message: 'Floor' }
        : /* i18n */ { id: 'node.slab.panel.surface', message: 'Surface' },
      min: MIN_ELEVATION,
      max: upTo(bound, slab.elevation),
      precision: 3,
    },
    {
      ...length,
      key: 'anchor',
      label: slab.recessed
        ? /* i18n */ { id: 'node.slab.panel.rim', message: 'Rim' }
        : /* i18n */ { id: 'node.slab.panel.base', message: 'Base' },
      min: MIN_ELEVATION,
      max: upTo(bound - (slab.elevation - anchor), anchor),
      precision: 3,
    },
    slab.recessed
      ? {
          ...length,
          key: 'depth',
          label: /* i18n */ { id: 'node.slab.panel.depth', message: 'Depth' },
          min: MIN_SLAB_THICKNESS,
          max: 1000,
        }
      : {
          ...length,
          key: 'thickness',
          label: /* i18n */ { id: 'node.slab.panel.thickness', message: 'Thickness' },
          min: MIN_SLAB_THICKNESS,
          max: Math.max(slab.thickness, Math.min(1000, bound - anchor)),
        },
    ...(slab.recessed
      ? []
      : [
          {
            key: 'foundation',
            kind: 'enum',
            display: 'segmented',
            label: /* i18n */ { id: 'node.slab.panel.foundation', message: 'Foundation' },
            options: ['fixed', 'terrain'],
            optionLabels: {
              fixed: /* i18n */ { id: 'node.slab.panel.fixed', message: 'Fixed' },
              terrain: /* i18n */ {
                id: 'node.slab.panel.followsTerrain',
                message: 'Follows terrain',
              },
            },
            ...(slab.fillToTerrain
              ? {
                  hint: /* i18n */ {
                    id: 'node.slab.panel.extendsThePerimeterDownToTerrain',
                    message:
                      'Extends the perimeter down to terrain. The flat surface, base, and thickness stay unchanged.',
                  },
                }
              : {}),
          } as const satisfies ParamField<ParamValues>,
        ]),
    {
      key: 'preset',
      kind: 'preset',
      label: /* i18n */ { id: 'node.slab.presets', message: 'Presets' },
      presets,
    },
  ]
}

function slabGroups(slab: SlabNode, context: ParametricTargetContext): ParamGroup<ParamValues>[] {
  const holes = { label: 'Holes', fields: [surfaceHoleField(slab, context)] }
  // The height, foundation and finishes of a footprint's floor are its building's.
  if (slab.plateRole === 'base') return [holes]
  return [
    { label: 'Elevation', fields: elevationFields(slab, context) },
    {
      label: 'Info',
      fields: [
        {
          key: 'area',
          kind: 'text',
          readOnly: true,
          label: /* i18n */ { id: 'node.slab.panel.area', message: 'Area' },
        },
        // Its code is shown under the row and it goes from there: a counted custom row.
        ...(slab.surfaceScript
          ? [
              {
                key: 'surfaceScript',
                kind: 'custom',
                component: SlabScriptRow,
              } as const,
            ]
          : []),
      ],
    },
    holes,
  ]
}

export const slabParametrics: ParametricDescriptor<SlabNode> = {
  // The fields several slabs share; one slab shows the `target` rows.
  groups: [
    {
      label: 'Elevation',
      fields: [
        { key: 'elevation', kind: 'number', unit: 'm', min: -1, max: 1, step: 0.01 },
        {
          key: 'thickness',
          kind: 'number',
          unit: 'm',
          min: MIN_SLAB_THICKNESS,
          max: 1000,
          step: 0.01,
          visibleIf: (n) => !n.recessed,
        },
      ],
    },
  ],
  target: {
    groups: slabGroups,
    value: (slab, key, { display }) => {
      const unit = display?.unit ?? 'metric'
      switch (key) {
        case 'anchor':
          return getSlabAnchorElevation(slab)
        case 'depth':
          return getSlabRecessDepth(slab)
        case 'foundation':
          return slab.fillToTerrain ? 'terrain' : 'fixed'
        case 'preset':
          return activePreset(slab, unit)
        case 'area':
          return formatAreaLabel(ringArea(slab.polygon), unit, 2)
        default:
          return (slab as Record<string, unknown>)[key]
      }
    },
    preview: (slab, patch, { sceneApi }) =>
      slabInspectorPatch(slab, patch, sceneApi.nodes() as Nodes),
    commit: (slab, patch, { sceneApi }) => {
      const data = slabInspectorPatch(slab, patch, sceneApi.nodes() as Nodes)
      if (data) sceneApi.update(slab.id as AnyNodeId, data as Partial<AnyNode>)
    },
    actions: (slab, { sceneApi }) =>
      surfaceHoleActions(slab).map((action) => ({
        label: action.label,
        onClick: (node) => action.run({ node: node as AnyNode, sceneApi }),
      })),
  },
}
