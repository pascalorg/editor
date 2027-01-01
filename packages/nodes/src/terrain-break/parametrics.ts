import {
  formatNumber,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamValues,
  persistedTerrainFieldOf,
  type SiteNode,
  type TerrainBreakNode,
  terrainBreakFacts,
} from '@pascal-app/core'
import { writeOrSay } from '../shared/refused-edit'
import { commitTerrainBreakEdit } from './edit'
import { BREAK_KINDS, KIND_LABEL, SIDE_MODES, SIDES } from './options'

function measured(node: TerrainBreakNode, { sceneApi, display }: ParametricTargetContext) {
  const nodes = sceneApi.nodes()
  const site = node.parentId ? sceneApi.get<SiteNode>(node.parentId as SiteNode['id']) : undefined
  const field = site && persistedTerrainFieldOf(site, nodes)
  if (!field) return {}
  const fixed = (value: number) =>
    formatNumber(value, { locale: display?.locale ?? 'en', min: 2, max: 2 })
  const facts = terrainBreakFacts(node, field)
  return {
    length: /* i18n */ {
      id: 'node.terrainBreak.panel.length',
      message: 'Length: {length} m',
      values: { length: fixed(facts.lengthM) },
    },
    drop: /* i18n */ {
      id: 'node.terrainBreak.panel.drop',
      message: 'Drop: {least}–{most} m',
      values: { least: fixed(facts.dropMinM), most: fixed(facts.dropMaxM) },
    },
    area: /* i18n */ {
      id: 'node.terrainBreak.panel.area',
      message: 'Vertical area: {area} m²',
      values: { area: fixed(facts.faceAreaM2) },
    },
  }
}

/** The break's own fields that one row sets. */
export function terrainBreakRowPatch(patch: ParamValues): Partial<TerrainBreakNode> {
  if ('line' in patch) return { line: JSON.parse(String(patch.line)) }
  for (const side of ['left', 'right'] as const) {
    const mode = patch[`${side}Mode`]
    if (mode) return { [side]: mode === 'ground' ? 'ground' : 0 }
  }
  return patch as Partial<TerrainBreakNode>
}

export const terrainBreakParametrics: ParametricDescriptor<TerrainBreakNode> = {
  groups: [],
  extractionGroups: [{ label: 'Vertical boundary', fields: [] }],
  target: {
    groups(node, context) {
      const facts = measured(node, context)
      return [
        {
          label: 'Vertical boundary',
          defaultExpanded: true,
          fields: [
            {
              key: 'kind',
              label: KIND_LABEL,
              kind: 'enum',
              options: Object.keys(BREAK_KINDS),
              optionLabels: BREAK_KINDS,
              hint: facts.area,
            },
            ...(['left', 'right'] as const).flatMap((side) => [
              {
                key: `${side}Mode`,
                label: SIDES[side].side,
                kind: 'enum' as const,
                options: Object.keys(SIDE_MODES),
                optionLabels: SIDE_MODES,
                hint: side === 'right' ? facts.drop : undefined,
              },
              ...(typeof node[side] === 'number'
                ? [
                    {
                      key: side,
                      label: SIDES[side].elevation,
                      kind: 'number' as const,
                      unit: 'm',
                      step: 0.05,
                      hint: /* i18n */ {
                        id: 'node.terrainBreak.panel.sides',
                        message:
                          'Absolute Site elevations in metres. Looking along the line, left is to your left. A closed counterclockwise ring has its inside on the left. Keep ground never blends across the boundary.',
                      },
                    },
                  ]
                : []),
            ]),
            {
              key: 'line',
              label: /* i18n */ {
                id: 'node.terrainBreak.panel.line',
                message: 'Line in Site metres',
              },
              kind: 'text',
              hint: /* i18n */ {
                id: 'node.terrainBreak.panel.pairs',
                message:
                  'Use [x,z] pairs. Open lines must be straight and span the lot. Closed convex rings repeat the first point. Crossings and bent open lines are not supported.',
              },
            },
            {
              key: 'measured',
              label: /* i18n */ {
                id: 'node.terrainBreak.panel.measured',
                message: 'Measured boundary',
              },
              kind: 'text',
              readOnly: true,
            },
          ],
        },
      ]
    },
    value(node, key, context) {
      if (key === 'line') return JSON.stringify(node.line)
      if (key === 'leftMode') return node.left === 'ground' ? 'ground' : 'height'
      if (key === 'rightMode') return node.right === 'ground' ? 'ground' : 'height'
      if (key !== 'measured') return node[key as keyof TerrainBreakNode]
      const { length } = measured(node, context)
      return length ? (context.display?.i18n?._(length) ?? '') : ''
    },
    // The ground on both sides changes with every row: it is worked out once, on release.
    preview: () => null,
    commit: (node, patch, { sceneApi }) =>
      void writeOrSay(() => commitTerrainBreakEdit(sceneApi, node.id, terrainBreakRowPatch(patch))),
  },
}
