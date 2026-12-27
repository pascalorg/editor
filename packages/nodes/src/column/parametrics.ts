import {
  ColumnBaseStyle,
  ColumnCapitalStyle,
  ColumnCarvingPlacement,
  ColumnCrossSection,
  type ColumnNode,
  ColumnPanelShape,
  type ColumnPresetId,
  ColumnShaftDetail,
  ColumnShaftProfile,
  ColumnStyle,
  ColumnSupportStyle,
  formatLinearMeasurement,
  isNativeColumn,
  type MessageDescriptor,
  type ParamAction,
  type ParametricDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  writePlacementEditPlan,
} from '@pascal-app/core'
import { armMaterialPaint } from '@pascal-app/editor'
import { leanToPostOmissionPatchesOnDelete } from '../shared/lean-to-post-omissions'
import { isManagedColumn } from './edit-policy'
import { planColumnEdit } from './hosted-resize'
import { postEdit, postFields, postFit, postValue } from './post'
import {
  COLUMN_PRESET_LABELS,
  COLUMN_PROPORTION_PRESETS,
  columnPresetUpdates,
  columnSectionReset,
  proportionUpdates,
  shaftProfileUpdates,
} from './presets'

const COLUMN_OPTION_LABELS: Record<string, MessageDescriptor> = {
  plain: /* i18n */ { id: 'node.column.panel.plain', message: 'Plain' },
  faceted: /* i18n */ { id: 'node.column.panel.faceted', message: 'Faceted' },
  fluted: /* i18n */ { id: 'node.column.panel.fluted', message: 'Fluted' },
  'lathe-turned': /* i18n */ { id: 'node.column.panel.latheTurned', message: 'Lathe Turned' },
  'dravidian-carved': /* i18n */ {
    id: 'node.column.panel.dravidianCarved',
    message: 'Dravidian Carved',
  },
  cluster: /* i18n */ { id: 'node.column.panel.cluster', message: 'Cluster' },
  round: /* i18n */ { id: 'node.column.panel.round', message: 'Round' },
  square: /* i18n */ { id: 'node.column.panel.square', message: 'Square' },
  rectangular: /* i18n */ { id: 'node.column.panel.rectangular', message: 'Rectangular' },
  octagonal: /* i18n */ { id: 'node.column.panel.octagonal', message: 'Octagonal' },
  'sixteen-sided': /* i18n */ { id: 'node.column.panel.sixteenSided', message: 'Sixteen Sided' },
  straight: /* i18n */ { id: 'node.column.panel.straight', message: 'Straight' },
  tapered: /* i18n */ { id: 'node.column.panel.tapered', message: 'Tapered' },
  bulged: /* i18n */ { id: 'node.column.panel.bulged', message: 'Bulged' },
  baluster: /* i18n */ { id: 'node.column.panel.baluster', message: 'Baluster' },
  hourglass: /* i18n */ { id: 'node.column.panel.hourglass', message: 'Hourglass' },
  none: /* i18n */ { id: 'node.column.panel.none', message: 'None' },
  spiral: /* i18n */ { id: 'node.column.panel.spiral', message: 'Spiral' },
  panelled: /* i18n */ { id: 'node.column.panel.panelled', message: 'Panelled' },
  rectangle: /* i18n */ { id: 'node.column.panel.rectangle', message: 'Rectangle' },
  arched: /* i18n */ { id: 'node.column.panel.arched', message: 'Arched' },
  diamond: /* i18n */ { id: 'node.column.panel.diamond', message: 'Diamond' },
  'simple-square': /* i18n */ { id: 'node.column.panel.simpleSquare', message: 'Simple Square' },
  'round-rings': /* i18n */ { id: 'node.column.panel.roundRings', message: 'Round Rings' },
  'square-plinth': /* i18n */ { id: 'node.column.panel.squarePlinth', message: 'Square Plinth' },
  'stepped-square': /* i18n */ { id: 'node.column.panel.steppedSquare', message: 'Stepped Square' },
  lotus: /* i18n */ { id: 'node.column.panel.lotus', message: 'Lotus' },
  'ribbed-lotus': /* i18n */ { id: 'node.column.panel.ribbedLotus', message: 'Ribbed Lotus' },
  'panelled-pedestal': /* i18n */ {
    id: 'node.column.panel.panelledPedestal',
    message: 'Panelled Pedestal',
  },
  simple: /* i18n */ { id: 'node.column.panel.simple', message: 'Simple' },
  'simple-slab': /* i18n */ { id: 'node.column.panel.simpleSlab', message: 'Simple Slab' },
  rounded: /* i18n */ { id: 'node.column.panel.rounded', message: 'Rounded' },
  stepped: /* i18n */ { id: 'node.column.panel.stepped', message: 'Stepped' },
  doric: /* i18n */ { id: 'node.column.panel.doric', message: 'Doric' },
  volute: /* i18n */ { id: 'node.column.panel.volute', message: 'Volute' },
  'ionic-volute': /* i18n */ { id: 'node.column.panel.ionicVolute', message: 'Ionic Volute' },
  'leaf-carved': /* i18n */ { id: 'node.column.panel.leafCarved', message: 'Leaf Carved' },
  'corinthian-leaf': /* i18n */ {
    id: 'node.column.panel.corinthianLeaf',
    message: 'Corinthian Leaf',
  },
  'south-indian-bracket': /* i18n */ {
    id: 'node.column.panel.southIndianBracket',
    message: 'South Indian Bracket',
  },
  'wood-bracket': /* i18n */ { id: 'node.column.panel.woodBracket', message: 'Wood Bracket' },
  shaft: /* i18n */ { id: 'node.column.panel.shaft', message: 'Shaft' },
  base: /* i18n */ { id: 'node.column.panel.base', message: 'Base' },
  capital: /* i18n */ { id: 'node.column.panel.capital', message: 'Capital' },
  all: /* i18n */ { id: 'node.column.panel.all', message: 'All' },
  frame: /* i18n */ { id: 'node.column.panel.frame', message: 'Frame' },
}
const detailFields = [
  [
    'fluteCount',
    /* i18n */ { id: 'node.column.panel.fluteCount', message: 'Flute Count' },
    0,
    32,
    1,
  ],
  [
    'fluteDepth',
    /* i18n */ { id: 'node.column.panel.fluteDepth', message: 'Flute Depth' },
    0.005,
    0.08,
    0.005,
  ],
  [
    'fluteWidth',
    /* i18n */ { id: 'node.column.panel.fluteWidth', message: 'Flute Width' },
    0.005,
    0.1,
    0.005,
  ],
  [
    'spiralRibCount',
    /* i18n */ { id: 'node.column.panel.spiralRibCount', message: 'Spiral Ribs' },
    0,
    32,
    1,
  ],
  [
    'spiralTwist',
    /* i18n */ { id: 'node.column.panel.spiralTwist', message: 'Spiral Turns' },
    -3,
    3,
    0.1,
  ],
  [
    'panelCount',
    /* i18n */ { id: 'node.column.panel.panelCount', message: 'Carved Panels' },
    0,
    24,
    1,
  ],
  [
    'panelInsetDepth',
    /* i18n */ { id: 'node.column.panel.panelInsetDepth', message: 'Panel Relief' },
    0,
    0.1,
    0.005,
  ],
  [
    'latheRingCount',
    /* i18n */ { id: 'node.column.panel.latheRingCount', message: 'Lathe Rings' },
    0,
    32,
    1,
  ],
  ['voluteCount', /* i18n */ { id: 'node.column.panel.voluteCount', message: 'Volutes' }, 0, 8, 1],
  [
    'voluteSize',
    /* i18n */ { id: 'node.column.panel.voluteSize', message: 'Volute Size' },
    0.02,
    0.3,
    0.01,
  ],
  ['leafCount', /* i18n */ { id: 'node.column.panel.leafCount', message: 'Leaves' }, 0, 48, 1],
  ['leafRows', /* i18n */ { id: 'node.column.panel.leafRows', message: 'Leaf Rows' }, 0, 4, 1],
  [
    'bracketDepth',
    /* i18n */ { id: 'node.column.panel.bracketDepth', message: 'Bracket Depth' },
    0,
    1.5,
    0.01,
  ],
  [
    'bracketTierCount',
    /* i18n */ { id: 'node.column.panel.bracketTierCount', message: 'Bracket Tiers' },
    0,
    8,
    1,
  ],
  [
    'pendantCount',
    /* i18n */ { id: 'node.column.panel.pendantCount', message: 'Pendants' },
    0,
    16,
    1,
  ],
  [
    'baseRibCount',
    /* i18n */ { id: 'node.column.panel.baseRibCount', message: 'Base Ribs' },
    0,
    48,
    1,
  ],
  [
    'baseCarvingLevel',
    /* i18n */ { id: 'node.column.panel.baseCarvingLevel', message: 'Base Carving' },
    0,
    4,
    1,
  ],
  [
    'capitalCarvingLevel',
    /* i18n */ { id: 'node.column.panel.capitalCarvingLevel', message: 'Capital Carving' },
    0,
    4,
    1,
  ],
] as const

type Field = ParamField<ParamValues>
const presets = (Object.keys(COLUMN_PRESET_LABELS) as ColumnPresetId[]).map((id) => ({
  id,
  label: COLUMN_PRESET_LABELS[id],
  image: `/icons/column-presets/${id}.webp`,
  patch: columnPresetUpdates(id),
}))
function columnGroups(node: ColumnNode, ctx: ParametricTargetContext): ParamGroup<ParamValues>[] {
  if (node.role === 'post')
    return [{ label: 'Post', defaultExpanded: true, fields: postFields(node, ctx) }]
  const groups: ParamGroup<ParamValues>[] = []
  const group = (label: string, fields: (Field | false)[], defaultExpanded = false) => {
    const active = fields.filter((f): f is Field => !!f)
    if (active.length) groups.push({ label, fields: active, defaultExpanded })
  }
  const choice = (key: keyof ColumnNode, label: string, options: readonly string[]): Field => ({
    key,
    label,
    kind: 'enum',
    options,
    optionLabels: COLUMN_OPTION_LABELS,
  })
  const number = (
    key: keyof ColumnNode | 'ringPairs',
    label: string,
    min: number,
    max: number,
    step: number,
    unit = 'm',
  ): Field => ({ key, label, kind: 'number', min, max, step, unit, precision: step === 1 ? 0 : 3 })
  const managed = isManagedColumn(node)
  const brace = node.supportStyle !== 'vertical'
  const rectangular = node.crossSection === 'rectangular'
  const radial = ['round', 'octagonal', 'sixteen-sided'].includes(node.crossSection)
  const spatial = ['tripod', 'trestle', 'box-frame'].includes(node.supportStyle)
  const profile = node.shaftProfile
  const hasPanels =
    node.panelCount > 0 || node.style === 'dravidian-carved' || node.shaftDetail === 'panelled'
  const shaftFields = detailFields.filter(([field]) => {
    if (field.startsWith('flute'))
      return node.crossSection === 'round' && (node.fluteCount > 0 || node.shaftDetail === 'fluted')
    if (field.startsWith('spiral')) return node.spiralRibCount > 0 || node.shaftDetail === 'spiral'
    if (field.startsWith('panel')) return hasPanels
    if (field === 'latheRingCount')
      return node.latheRingCount > 0 || node.shaftDetail === 'lathe-turned'
    return false
  })
  const capitalFields = detailFields.filter(([field]) => {
    if (node.capitalStyle === 'none') return false
    if (field.startsWith('volute')) return ['volute', 'ionic-volute'].includes(node.capitalStyle)
    if (field.startsWith('leaf'))
      return ['leaf-carved', 'corinthian-leaf'].includes(node.capitalStyle)
    if (field.startsWith('bracket') || field === 'pendantCount')
      return ['south-indian-bracket', 'wood-bracket'].includes(node.capitalStyle)
    return field === 'capitalCarvingLevel' && ['capital', 'all'].includes(node.carvingPlacement)
  })
  const baseFields = detailFields.filter(
    ([field]) =>
      node.baseStyle !== 'none' &&
      ((field === 'baseRibCount' && ['lotus', 'ribbed-lotus'].includes(node.baseStyle)) ||
        (field === 'baseCarvingLevel' && ['base', 'all'].includes(node.carvingPlacement))),
  )

  const detail = ([key, label, min, max, step]: (typeof detailFields)[number]): Field => ({
    kind: 'number',
    key,
    label,
    min,
    max,
    step,
    precision: step === 1 ? 0 : 3,
    unit: key === 'spiralTwist' ? 'turns' : step === 1 ? '' : 'm',
  })
  if (!node.source) {
    if (!managed)
      group('Shape presets', [{ key: 'preset', kind: 'preset', label: 'Shape presets', presets }])
    group(
      'Shape',
      [
        !managed && choice('supportStyle', 'Support', ColumnSupportStyle.options),
        !brace && choice('style', 'Style', ColumnStyle.options),
        !brace && !managed && choice('crossSection', 'Cross section', ColumnCrossSection.options),
        !brace && number('edgeSoftness', 'Edge softness', 0, 0.12, 0.005),
        !brace && !radial && number('shaftCornerRadius', 'Corner radius', 0, 0.3, 0.005),
      ],
      true,
    )
    const shape: Field[] = []
    if (!managed) {
      if (!brace)
        shape.push({
          key: 'proportions',
          kind: 'preset',
          label: 'Proportions',
          presets: Object.entries(COLUMN_PROPORTION_PRESETS).map(([id, { label }]) => ({
            id,
            label,
            patch: { proportions: id },
          })),
        })
      shape.push(number('height', 'Height', 0.2, 1000, 0.05))
      if (brace) {
        if (!['v-frame', 'y-frame'].includes(node.supportStyle))
          shape.push(
            number(
              'braceBottomSpread',
              spatial || node.supportStyle === 'portal-frame' ? 'Width span' : 'Bottom spread',
              0.2,
              1000,
              0.05,
            ),
          )
        if (node.supportStyle !== 'portal-frame')
          shape.push(
            number(
              'braceTopSpread',
              spatial
                ? 'Depth span'
                : ['y-frame', 'v-frame'].includes(node.supportStyle)
                  ? 'Fork spread'
                  : 'Top spread',
              0,
              node.supportStyle === 'a-frame' ? Math.max(0.2, node.braceBottomSpread) : 1000,
              0.05,
            ),
          )
        shape.push(
          number('braceWidth', 'Member width', 0.01, 1000, 0.01),
          number('braceDepth', 'Member depth', 0.01, 1000, 0.01),
          { key: 'bracePlateEnabled', kind: 'boolean', label: 'Connector plates' },
        )
      } else {
        shape.push(number('width', radial ? 'Diameter' : 'Width', 0.1, 1000, 0.02))
        if (rectangular) shape.push(number('depth', 'Depth', 0.1, 1000, 0.02))
      }
    }
    group('Size', shape, true)
    if (!brace) {
      group('Profile', [
        choice('shaftProfile', 'Profile', ColumnShaftProfile.options),
        number(
          'shaftStartScale',
          profile === 'tapered' ? 'Bottom scale' : 'End scale',
          0.2,
          2,
          0.02,
          '×',
        ),
        profile === 'tapered' && number('shaftEndScale', 'Top scale', 0.2, 2, 0.02, '×'),
        profile === 'tapered' && number('shaftTaper', 'Taper', 0, 0.85, 0.01, ''),
        !['straight', 'tapered'].includes(profile) &&
          number('shaftBulge', 'Bulge', -0.5, 0.8, 0.01, ''),
        number('shaftTwistStep', 'Twist per segment', -90, 90, 5, '°'),
        Math.abs(node.shaftTwistStep) > 0.001 &&
          number('shaftSegmentCount', 'Segments', 1, 64, 1, ''),
      ])
      const base = node.baseStyle !== 'none'
      if (!managed)
        group('Base', [
          choice('baseStyle', 'Base style', ColumnBaseStyle.options),
          base && number('baseHeight', 'Base height', 0, 1000, 0.01),
          base && number('baseWidthScale', 'Base width', 0.4, 3, 0.02, '×'),
          base && rectangular && number('baseDepthScale', 'Base depth', 0.4, 3, 0.02, '×'),
          base && number('basePlinthHeightRatio', 'Plinth height', 0.2, 0.7, 0.01, ''),
          base && number('baseRoundBandScale', 'Band scale', 0.5, 1.2, 0.02, '×'),
          base && number('baseNeckScale', 'Neck scale', 0.35, 1, 0.02, '×'),
          base && number('baseTierCount', 'Base tiers', 1, 8, 1, ''),
          base && number('baseStepSpread', 'Step spread', 0, 1, 0.01, ''),
          ...baseFields.map(detail),
        ])
      const capital = node.capitalStyle !== 'none'
      group('Capital', [
        choice('capitalStyle', 'Capital style', ColumnCapitalStyle.options),
        capital && number('capitalHeight', 'Capital height', 0, 1000, 0.01),
        capital && number('capitalWidthScale', 'Capital width', 0.4, 3, 0.02, '×'),
        capital && rectangular && number('capitalDepthScale', 'Capital depth', 0.4, 3, 0.02, '×'),
        capital && number('capitalTierCount', 'Capital tiers', 1, 8, 1, ''),
        capital && number('capitalStepSpread', 'Step spread', 0, 1, 0.01, ''),
        ...capitalFields.map(detail),
      ])
      group('Surface details', [
        choice('shaftDetail', 'Shaft detail', ColumnShaftDetail.options),
        ...shaftFields.map(detail),
        hasPanels && choice('panelShape', 'Panel shape', ColumnPanelShape.options),
        number('ringPairs', 'Ring pairs', 0, 8, 1, ''),
        node.ringCount > 0 && number('ringThickness', 'Ring thickness', 0.01, 0.14, 0.005),
        node.ringCount > 0 && number('ringSpread', 'Ring spread', 0.04, 0.45, 0.01),
        choice('carvingPlacement', 'Carving placement', ColumnCarvingPlacement.options),
      ])
    }
  }
  group('Transform', [number('rotation', 'Rotation', -Math.PI, Math.PI, Math.PI / 180, 'rad')])
  return groups
}

function columnPatch(node: ColumnNode, patch: ParamValues): Partial<ColumnNode> {
  if (node.role === 'post') return postEdit(node, patch)
  if ('proportions' in patch)
    return proportionUpdates(node, patch.proportions as keyof typeof COLUMN_PROPORTION_PRESETS)
  // A preset already contains its own complete detail values.
  if (Object.keys(patch).length !== 1) return patch
  if ('shaftProfile' in patch)
    return shaftProfileUpdates(ColumnShaftProfile.parse(patch.shaftProfile))
  if ('shaftStartScale' in patch && node.shaftProfile !== 'tapered')
    return { ...patch, shaftEndScale: Number(patch.shaftStartScale) }
  if (
    'shaftTwistStep' in patch &&
    Math.abs(Number(patch.shaftTwistStep)) > 0.001 &&
    node.shaftSegmentCount < 8
  )
    return { ...patch, shaftSegmentCount: 12 }
  if ('ringPairs' in patch)
    return {
      ringCount: Math.round(Number(patch.ringPairs)) * 2,
      ringPlacement: 'ends',
      ringSpread: node.ringSpread ?? 0.16,
      ringThickness: node.ringThickness ?? 0.055,
    }
  if ('ringSpread' in patch) return { ...patch, ringPlacement: 'ends' }
  if ('braceBottomSpread' in patch && node.supportStyle === 'a-frame')
    return {
      ...patch,
      braceTopSpread: Math.min(node.braceTopSpread, Number(patch.braceBottomSpread)),
    }
  if ('width' in patch)
    return {
      ...patch,
      radius: Number(patch.width) / 2,
      ...(node.crossSection === 'rectangular' ? {} : { depth: Number(patch.width) }),
    }
  if ('baseWidthScale' in patch && node.crossSection !== 'rectangular')
    return { ...patch, baseDepthScale: Number(patch.baseWidthScale) }
  if ('capitalWidthScale' in patch && node.crossSection !== 'rectangular')
    return { ...patch, capitalDepthScale: Number(patch.capitalWidthScale) }
  if ('baseStyle' in patch) {
    const baseStyle = patch.baseStyle as ColumnNode['baseStyle']
    return {
      baseStyle,
      ...(baseStyle === 'none'
        ? {}
        : {
            baseHeight: Math.max(node.baseHeight, 0.12),
            baseTierCount:
              baseStyle === 'stepped-square'
                ? Math.max(node.baseTierCount ?? 3, 3)
                : node.baseTierCount,
            baseWidthScale: Math.max(
              node.baseWidthScale ?? 1.24,
              baseStyle === 'stepped-square' ? 1.42 : 1.24,
            ),
            baseDepthScale: Math.max(
              node.baseDepthScale ?? 1.24,
              baseStyle === 'stepped-square' ? 1.42 : 1.24,
            ),
            baseStepSpread:
              baseStyle === 'stepped-square'
                ? Math.max(node.baseStepSpread ?? 0.34, 0.34)
                : node.baseStepSpread,
            basePlinthHeightRatio:
              baseStyle === 'round-rings'
                ? (node.basePlinthHeightRatio ?? 0.44)
                : node.basePlinthHeightRatio,
            baseRoundBandScale:
              baseStyle === 'round-rings'
                ? (node.baseRoundBandScale ?? 0.92)
                : node.baseRoundBandScale,
            baseNeckScale:
              baseStyle === 'round-rings' ? (node.baseNeckScale ?? 0.72) : node.baseNeckScale,
          }),
    }
  }
  if ('capitalStyle' in patch) {
    const capitalStyle = patch.capitalStyle as ColumnNode['capitalStyle']
    return {
      capitalStyle,
      ...(capitalStyle === 'none'
        ? {}
        : {
            capitalHeight: Math.max(node.capitalHeight, 0.12),
            capitalTierCount:
              capitalStyle === 'stepped'
                ? Math.max(node.capitalTierCount ?? 3, 3)
                : node.capitalTierCount,
            capitalWidthScale: Math.max(
              node.capitalWidthScale ?? 1.3,
              capitalStyle === 'stepped' ? 1.42 : 1.28,
            ),
            capitalDepthScale: Math.max(
              node.capitalDepthScale ?? 1.3,
              capitalStyle === 'stepped' ? 1.42 : 1.28,
            ),
            capitalStepSpread:
              capitalStyle === 'stepped'
                ? Math.max(node.capitalStepSpread ?? 0.34, 0.34)
                : node.capitalStepSpread,
          }),
    }
  }

  return patch
}

function apply(node: ColumnNode, patch: ParamValues, ctx: ParametricTargetContext) {
  const fresh = ctx.sceneApi.get(node.id)
  if (!isNativeColumn(fresh)) return
  const updates = planColumnEdit(node.id, columnPatch(fresh, patch), ctx.sceneApi)
  if (updates?.length)
    writePlacementEditPlan(ctx.sceneApi, { changes: updates.map(([id, data]) => ({ id, data })) })
}
export const columnParametrics: ParametricDescriptor<ColumnNode> = {
  groups: [],
  onDelete: leanToPostOmissionPatchesOnDelete,
  target: {
    groups: columnGroups,
    value(node, key) {
      if (node.role === 'post') return postValue(node, key)
      if (key === 'preset')
        return presets.find((p) =>
          Object.entries(p.patch).every(([k, v]) => node[k as keyof ColumnNode] === v),
        )?.id
      if (key === 'ringPairs') return Math.ceil(node.ringCount / 2)
      if (key === 'width' && ['round', 'octagonal', 'sixteen-sided'].includes(node.crossSection))
        return node.radius * 2
      return node[key as keyof ColumnNode]
    },
    preview(node, patch, { sceneApi }) {
      return (
        (planColumnEdit(node.id, columnPatch(node, patch), sceneApi)?.find(
          ([id]) => id === node.id,
        )?.[1] as Partial<ColumnNode>) ?? null
      )
    },
    commit: apply,
    actions(node, ctx) {
      const actions: ParamAction<ColumnNode>[] = []
      if (node.role === 'post') {
        const fit = postFit(node, ctx)
        if (fit && fit.height > 0.3 && Math.abs(fit.height - node.height) > 0.001) {
          const length = formatLinearMeasurement(
            fit.height,
            ctx.display?.unit ?? 'metric',
            ctx.display?.metricNotation ?? 'meters',
          )
          actions.push({
            label: fit.beamId
              ? `Fit to the beam over it (${length})`
              : `Fit to the ceiling plane (${length})`,
            onClick: (current) => {
              const next = postFit(current, ctx)
              if (next && next.height > 0.3) apply(current, { height: next.height }, ctx)
            },
          })
        }
        actions.push({
          label: 'Make it a column',
          onClick: (current) => apply(current, { role: undefined, postBase: undefined }, ctx),
        })
      } else {
        const groups = columnGroups(node, ctx)
        for (const section of [
          'Shape',
          'Size',
          'Profile',
          'Base',
          'Capital',
          'Surface Details',
          'Materials',
          'Transform',
        ] as const) {
          if (
            section === 'Materials'
              ? isManagedColumn(node)
              : !groups.some((g) => g.label.toLowerCase() === section.toLowerCase())
          )
            continue
          actions.push({
            label: 'Reset ' + section.toLowerCase(),
            onClick: (current) => apply(current, columnSectionReset(section), ctx),
          })
        }
      }
      if (!isManagedColumn(node))
        actions.push({
          label: 'Paint materials',
          onClick: () => armMaterialPaint(undefined, 'surface'),
        })
      return actions
    },
  },
}
