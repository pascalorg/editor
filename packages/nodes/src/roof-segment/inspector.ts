import {
  type AnyNode,
  type AnyNodeId,
  createDefaultRidgeVentsForSegment,
  getActiveRoofHeight,
  getConicalRoofCoverage,
  getRoofSegmentDeckReach,
  getSegmentSlopeFrame,
  isAutoGutterEnabled,
  isAutoRidgeVentEnabled,
  isDefaultRidgeVentNode,
  isGlazedRoofSegment,
  isNativeRoof,
  MAX_ROOF_PITCH,
  type MessageDescriptor,
  MIN_ROOF_SEGMENT_DIMENSION,
  normalizeRoofSegmentTrim,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  queryNodes,
  ROOF_SHAPE_DEFAULTS,
  type RoofSegmentNode,
  type RoofSegmentTrim,
  type RoofType,
  roofBuildUpPatch,
  roofSegmentEaveProfile,
  roofTypeHasRakes,
  roofVentType,
} from '@pascal-app/core'
import { triggerSFX, turnActions, useEditor, useHandleGroup } from '@pascal-app/editor'
import {
  glazingFieldValue,
  glazingGroups,
  glazingPanelView,
  glazingPatch,
  roofSystemField,
} from '../roof/glazing-fields'
import { commitSeatedRoofEdit } from '../roof/roof-level-target'
import { roofTypeThumbnails } from '../roof/type-thumbnail-assets'
import {
  editedLayers,
  LAYERS,
  layerFieldValue,
  layerSetFields,
  layerSetReadouts,
} from '../shared/build-up-fields'
import { formatLayerDepth } from '../shared/layer-thickness'
import {
  roofBuildUpOfDeck,
  roofBuildUpPresetOptions,
  roofBuildUpPresetPatch,
  roofBuildUpPresetValue,
} from './panel-model'
import { isFittedPlane, roofResizeMinimum } from './resize-limits'
import { TRIM_GROUP } from './trim-handles'

type Fields = ParamField<ParamValues>[]
type Nodes = Record<AnyNodeId, AnyNode>

const ROOF_TYPES: Record<RoofType, MessageDescriptor> = {
  hip: /* i18n */ { id: 'node.roofSegment.panel.hip', message: 'Hip' },
  gable: /* i18n */ { id: 'node.roofSegment.panel.gable', message: 'Gable' },
  shed: /* i18n */ { id: 'node.roofSegment.panel.shed', message: 'Shed' },
  flat: /* i18n */ { id: 'node.roofSegment.panel.flat', message: 'Flat' },
  gambrel: /* i18n */ { id: 'node.roofSegment.panel.gambrel', message: 'Gambrel' },
  dutch: /* i18n */ { id: 'node.roofSegment.panel.dutch', message: 'Dutch' },
  mansard: /* i18n */ { id: 'node.roofSegment.panel.mansard', message: 'Mansard' },
  conical: /* i18n */ { id: 'node.roofSegment.panel.conical', message: 'Conical' },
  barrel: /* i18n */ { id: 'node.roofSegment.panel.barrel', message: 'Barrel' },
}

/** The sloped forms whose tails are cut at their eaves by the plane's eave cut. */
const EAVE_CUT_ROOF_TYPES: ReadonlySet<RoofType> = new Set(['gable', 'hip', 'shed'])

// Carpenter / roofer convention: rise over a 12" run, converted to degrees.
// atan(3/12) ≈ 14.04°, atan(6/12) ≈ 26.57°, atan(9/12) ≈ 36.87°, atan(12/12) = 45°.
const PITCH_PRESETS: { label: string; deg: number }[] = [
  { label: '3/12', deg: 14.04 },
  { label: '6/12', deg: 26.57 },
  { label: '9/12', deg: 36.87 },
  { label: '12/12', deg: 45 },
]

/** The proportions each broken form is shaped by: the field, its label and its range. */
const SHAPE_FIELDS: Partial<
  Record<
    RoofType,
    { key: keyof RoofSegmentNode; label: ParamText; min: number; max: number; unit?: 'm' }[]
  >
> = {
  gambrel: [
    {
      key: 'gambrelLowerWidthRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.kinkDepth', message: 'Kink Depth' },
      min: 0.1,
      max: 0.9,
    },
    {
      key: 'gambrelLowerHeightRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.kinkHeight', message: 'Kink Height' },
      min: 0.1,
      max: 0.9,
    },
  ],
  mansard: [
    {
      key: 'mansardSteepWidthRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.waistWidth', message: 'Waist Width' },
      min: 0.05,
      max: 0.45,
    },
    {
      key: 'mansardSteepHeightRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.waistHeight', message: 'Waist Height' },
      min: 0.1,
      max: 0.9,
    },
  ],
  dutch: [
    {
      key: 'dutchHipWidthRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.waistWidth', message: 'Waist Width' },
      min: 0.05,
      max: 0.45,
    },
    {
      key: 'dutchHipHeightRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.waistHeight', message: 'Waist Height' },
      min: 0.1,
      max: 0.9,
    },
    {
      key: 'dutchWaistLengthRatio',
      label: /* i18n */ { id: 'node.roofSegment.panel.waistLength', message: 'Waist Length' },
      min: 0.1,
      max: 1,
    },
    {
      key: 'dutchTopRakeThickness',
      label: /* i18n */ { id: 'node.roofSegment.panel.topRakeThick', message: 'Top Rake Thick.' },
      min: 0.01,
      max: 0.5,
      unit: 'm',
    },
    {
      key: 'dutchGabletRake',
      label: /* i18n */ { id: 'node.roofSegment.panel.topRakeLength', message: 'Top Rake Length' },
      min: 0,
      max: 3,
      unit: 'm',
    },
  ],
}

const EMPTY_TRIM: RoofSegmentTrim = {
  left: 0,
  right: 0,
  front: 0,
  back: 0,
  frontLeft: 0,
  frontRight: 0,
  backLeft: 0,
  backRight: 0,
  frontLeftX: 0,
  frontLeftZ: 0,
  frontRightX: 0,
  frontRightZ: 0,
  backLeftX: 0,
  backLeftZ: 0,
  backRightX: 0,
  backRightZ: 0,
}

const metadataOf = (node: Pick<RoofSegmentNode, 'metadata'>): Record<string, unknown> =>
  node.metadata && typeof node.metadata === 'object' && !Array.isArray(node.metadata)
    ? (node.metadata as Record<string, unknown>)
    : {}

/** A plane a lean-to keeps: its form is the lean-to's to choose. */
const isLeanToPlane = (node: RoofSegmentNode) => {
  const { managedByLeanTo, leanToRole } = metadataOf(node)
  return managedByLeanTo !== undefined && leanToRole === 'roof-segment'
}

const hasTrim = (node: RoofSegmentNode) =>
  Object.values(normalizeRoofSegmentTrim(node)).some((value) => value > 0)

/** The planes of its roof that take layers: glazed ones aside. */
function layeredPlanes(node: RoofSegmentNode, nodes: Nodes): RoofSegmentNode[] {
  const roof = node.parentId ? nodes[node.parentId as AnyNodeId] : undefined
  if (!isNativeRoof(roof)) return []
  return roof.children
    .map((id) => nodes[id as AnyNodeId])
    .filter(
      (child): child is RoofSegmentNode =>
        child?.type === 'roof-segment' && !isGlazedRoofSegment(child),
    )
}

const defaultVentIds = (node: RoofSegmentNode, nodes: Nodes) =>
  (node.children ?? []).filter((id) =>
    isDefaultRidgeVentNode(nodes[id as AnyNodeId], node.id),
  ) as AnyNodeId[]

const length = (
  key: string,
  label: ParamText,
  min: number,
  step: number,
  more: { max?: number; precision?: number; hint?: ParamText } = {},
): ParamField<ParamValues> => ({
  key,
  kind: 'number',
  label,
  unit: 'm',
  min,
  step,
  precision: 2,
  ...more,
})

function typeField(node: RoofSegmentNode): ParamField<ParamValues> {
  const unavailable = isLeanToPlane(node)
    ? /* i18n */ {
        id: 'node.roofSegment.panel.leanToKeepsForm',
        message: 'Its lean-to sets this form.',
      }
    : undefined
  return {
    key: 'roofType',
    kind: 'preset',
    presets: (Object.keys(ROOF_TYPES) as RoofType[]).map((roofType) => ({
      id: roofType,
      label: ROOF_TYPES[roofType],
      patch: { roofType },
      image: roofTypeThumbnails[roofType],
      ...(unavailable && { unavailable }),
    })),
  }
}

function trimGroup(node: RoofSegmentNode): ParamGroup<ParamValues> {
  const { roofType } = node
  const ridged = roofType !== 'shed' && roofType !== 'flat' && roofType !== 'barrel'
  return {
    label: 'Trim',
    fields: [
      {
        key: 'trim',
        kind: 'list',
        items: [
          {
            // Names the handle group it opens, so the row shows the edit in progress and its Done.
            key: `${node.id}/${TRIM_GROUP}`,
            label: /* i18n */ { id: 'node.roofSegment.panel.footprint', message: 'Footprint' },
            detail: hasTrim(node)
              ? /* i18n */ { id: 'node.roofSegment.panel.trimmed', message: 'Trimmed' }
              : /* i18n */ { id: 'node.roofSegment.panel.untrimmed', message: 'Not trimmed' },
            onSelect: () => {
              triggerSFX('sfx:item-pick')
              useHandleGroup.setState({ active: { nodeId: node.id, group: TRIM_GROUP } })
            },
            ...(hasTrim(node) && {
              onRemove: () => {
                triggerSFX('sfx:item-pick')
                commitSeatedRoofEdit(
                  [{ id: node.id as AnyNodeId, data: { trim: EMPTY_TRIM } }],
                  node.id as AnyNodeId,
                )
              },
            }),
          },
        ],
      },
      ...(ridged
        ? [
            {
              key: 'autoRidgeVent',
              kind: 'boolean',
              label: /* i18n */ {
                id: 'node.roofSegment.panel.autoRidgeVent',
                message: 'Auto ridge vent',
              },
            } as const,
          ]
        : []),
    ],
  }
}

function footprintFields(node: RoofSegmentNode): Fields {
  const { roofType } = node
  if (roofType === 'conical')
    return [
      length(
        'diameter',
        /* i18n */ { id: 'node.roofSegment.panel.diameter', message: 'Diameter' },
        MIN_ROOF_SEGMENT_DIMENSION,
        0.5,
      ),
    ]
  const barrel = roofType === 'barrel'
  // A measured plane is sized to the centimetre, and may be smaller than one drawn by hand.
  const fitted = isFittedPlane(node)
  return [
    length(
      'width',
      barrel
        ? /* i18n */ { id: 'node.roofSegment.panel.length', message: 'Length' }
        : /* i18n */ { id: 'node.roofSegment.panel.width', message: 'Width' },
      roofResizeMinimum(node),
      fitted ? 0.01 : 0.5,
      fitted ? { precision: 3 } : {},
    ),
    length(
      'depth',
      barrel
        ? /* i18n */ { id: 'node.roofSegment.panel.span', message: 'Span' }
        : /* i18n */ { id: 'node.roofSegment.panel.depth', message: 'Depth' },
      roofResizeMinimum(node),
      fitted ? 0.01 : 0.5,
      fitted ? { precision: 3 } : {},
    ),
  ]
}

function coneFields(node: RoofSegmentNode): Fields {
  const degree = Math.PI / 180
  return [
    {
      key: 'clipped',
      kind: 'boolean',
      label: /* i18n */ {
        id: 'node.roofSegment.panel.clippedVersion',
        message: 'Clipped version',
      },
    },
    ...(getConicalRoofCoverage(node).fullCircle
      ? []
      : ([
          {
            key: 'startAngle',
            kind: 'number',
            label: /* i18n */ {
              id: 'node.roofSegment.panel.startAngle',
              message: 'Start Angle',
            },
            unit: 'rad',
            min: -Math.PI,
            max: Math.PI,
            step: degree,
          },
          {
            key: 'arcAngle',
            kind: 'number',
            label: /* i18n */ { id: 'node.roofSegment.panel.arc', message: 'Arc' },
            unit: 'rad',
            min: 15 * degree,
            max: 345 * degree,
            step: degree,
          },
        ] as const)),
  ]
}

function slopeGroup(node: RoofSegmentNode): ParamGroup<ParamValues> {
  if (node.roofType === 'barrel')
    return {
      label: 'Barrel arch',
      fields: [
        length(
          'rise',
          /* i18n */ { id: 'node.roof.barrelPanel.rise', message: 'Rise' },
          0.01,
          0.1,
          { max: node.depth / 2 },
        ),
        {
          key: 'barrelSegments',
          kind: 'number',
          label: /* i18n */ { id: 'node.roof.barrelPanel.archBays', message: 'Arch bays' },
          min: 4,
          max: 32,
          step: 1,
          hint: /* i18n */ {
            id: 'node.roof.barrelPanel.flatPanesFollowACircularArch',
            message: 'Flat panes follow a circular arch. Rise is measured from the eaves.',
          },
        },
      ],
    }
  return {
    label: 'Pitch',
    fields: [
      {
        key: 'pitch',
        kind: 'number',
        label: /* i18n */ { id: 'node.roofSegment.panel.angle', message: 'Angle' },
        unit: '°',
        min: 0,
        max: MAX_ROOF_PITCH,
        ...(isFittedPlane(node)
          ? {
              step: 0.1,
              precision: 2,
              hint: /* i18n */ {
                id: 'node.roofSegment.panel.fittedNote',
                message:
                  'Fitted roof plane. Check adjoining planes and finishes after edits. The fitted outline applies only to an unglazed shed plane.',
              },
            }
          : { step: 1 }),
      },
      {
        key: 'pitchPreset',
        kind: 'preset',
        label: /* i18n */ { id: 'node.roofSegment.panel.pitch', message: 'Pitch' },
        presets: PITCH_PRESETS.map(({ label, deg }) => ({
          id: String(deg),
          label,
          patch: { pitch: deg },
        })),
      },
    ],
  }
}

function structureFields(node: RoofSegmentNode): Fields {
  // With layers, the Layers section sets the deck and the covering and shows them.
  const ownDeck = !(isGlazedRoofSegment(node) || node.buildUp)
  return [
    length(
      'wallThickness',
      /* i18n */ { id: 'node.roofSegment.panel.wallThick', message: 'Wall Thick.' },
      0.05,
      0.05,
    ),
    ...(ownDeck
      ? [
          length(
            'deckThickness',
            /* i18n */ { id: 'node.roofSegment.panel.deckThick', message: 'Deck Thick.' },
            0.04,
            0.01,
          ),
        ]
      : []),
    node.roofType === 'barrel'
      ? length(
          'endOverhang',
          /* i18n */ { id: 'node.roofSegment.panel.endOverhang', message: 'End overhang' },
          0,
          0.05,
        )
      : length(
          'eaveOverhang',
          /* i18n */ { id: 'node.roofSegment.panel.eaveOverhang', message: 'Eave overhang' },
          0,
          0.05,
        ),
    ...(roofTypeHasRakes(node.roofType)
      ? [
          length(
            'gableOverhang',
            /* i18n */ { id: 'node.roofSegment.panel.gableOverhang', message: 'Gable overhang' },
            0,
            0.05,
          ),
        ]
      : []),
    ...(ownDeck
      ? [
          length(
            'shingleThickness',
            /* i18n */ { id: 'node.roofSegment.panel.shingleThick', message: 'Shingle Thick.' },
            0.02,
            0.01,
          ),
        ]
      : []),
    // How the rafter tails are cut at the eaves, the fascia and soffit with them.
    ...(EAVE_CUT_ROOF_TYPES.has(node.roofType) && node.pitch > 0
      ? [
          {
            key: 'eaveCut',
            kind: 'enum',
            display: 'segmented',
            label: /* i18n */ { id: 'node.roofSegment.panel.eaveCut', message: 'Eave cut' },
            options: ['plumb', 'square', 'plumb-level'],
            optionLabels: {
              plumb: /* i18n */ { id: 'node.roofSegment.panel.plumb', message: 'Plumb' },
              square: /* i18n */ { id: 'node.roofSegment.panel.square', message: 'Square' },
              'plumb-level': /* i18n */ {
                id: 'node.roofSegment.panel.plumbLevel',
                message: 'Plumb + level',
              },
            },
          } as const,
        ]
      : []),
    {
      key: 'fascia',
      kind: 'boolean',
      label: /* i18n */ { id: 'node.roofSegment.panel.fascia', message: 'Fascia' },
    },
    ...(node.fascia
      ? [
          length(
            'fasciaHeight',
            /* i18n */ { id: 'node.roofSegment.panel.fasciaHeight', message: 'Fascia height' },
            0.1,
            0.01,
          ),
        ]
      : []),
  ]
}

/** A deck or covering depth, stated and not edited: the layers set it. */
const depthReadout = (key: 'deckDepth' | 'coveringDepth'): ParamField<ParamValues> => ({
  key,
  kind: 'text',
  readOnly: true,
  label:
    key === 'deckDepth'
      ? /* i18n */ { id: 'node.roofSegment.buildUpSection.deck', message: 'Deck' }
      : /* i18n */ { id: 'node.roofSegment.buildUpSection.covering', message: 'Covering' },
})

function layerRows(node: RoofSegmentNode, context: ParametricTargetContext): Fields {
  const options = roofBuildUpPresetOptions(roofBuildUpPresetValue(node.buildUp))
  return [
    {
      key: 'layersPreset',
      kind: 'enum',
      label: /* i18n */ { id: 'node.roofSegment.buildUpSection.preset', message: 'Preset' },
      options: options.map((option) => option.value),
      optionLabels: Object.fromEntries(options.map((option) => [option.value, option.label])),
    },
    ...(node.buildUp
      ? layerSetFields(LAYERS.roof, node.buildUp, context)
      : layerSetReadouts(LAYERS.roof, roofBuildUpOfDeck(node.deckThickness), context).map(
          ({ key, label }) =>
            ({ key: `drawn.${key}`, kind: 'text', readOnly: true, label }) as const,
        )),
    depthReadout('deckDepth'),
    depthReadout('coveringDepth'),
  ]
}

function segmentGroups(
  node: RoofSegmentNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const { roofType } = node
  const conical = roofType === 'conical'
  const shape = SHAPE_FIELDS[roofType]
  // Its measured sheet holds its edges and layers: they are not the plane's to set.
  const fitted = isFittedPlane(node)
  return [
    ...(fitted ? [slopeGroup(node)] : []),
    { label: 'Roof system', fields: [roofSystemField(node)] },
    ...glazingGroups(node, context),
    { label: 'Roof Type', defaultExpanded: !fitted, fields: [typeField(node)] },
    ...(conical
      ? []
      : [
          trimGroup(node),
          {
            label: 'Drainage',
            fields: [
              {
                key: 'autoGutter',
                kind: 'boolean',
                label: /* i18n */ {
                  id: 'node.roofSegment.panel.autoGutters',
                  message: 'Auto gutters',
                },
              },
            ],
          } satisfies ParamGroup<ParamValues>,
        ]),
    { label: 'Footprint', fields: footprintFields(node) },
    ...(conical ? [{ label: 'Conical Shape', fields: coneFields(node) }] : []),
    {
      label: 'Wall Height',
      fields: [
        length(
          'wallHeight',
          /* i18n */ { id: 'node.roofSegment.panel.wall', message: 'Wall' },
          0,
          0.1,
        ),
      ],
    },
    ...(fitted ? [] : [slopeGroup(node)]),
    ...(shape
      ? [
          {
            label: 'Shape',
            fields: shape.map(
              (field): ParamField<ParamValues> => ({
                ...field,
                kind: 'number',
                step: 0.01,
              }),
            ),
          },
        ]
      : []),
    ...(fitted ? [] : [{ label: 'Structure', fields: structureFields(node) }]),
    ...(fitted || isGlazedRoofSegment(node)
      ? []
      : [{ label: 'Layers', fields: layerRows(node, context) }]),
    {
      label: 'Position',
      fields: [
        { key: 'position', kind: 'vec3' },
        ...(canTurn(node)
          ? [
              {
                key: 'rotation',
                kind: 'number',
                label: /* i18n */ {
                  id: 'node.roofSegment.panel.rotation',
                  message: 'Rotation',
                },
                unit: 'rad',
                min: -Math.PI,
                max: Math.PI,
                step: Math.PI / 180,
              } as const,
            ]
          : []),
      ],
    },
  ]
}

/** A full cone reads the same at any angle. */
const canTurn = (node: RoofSegmentNode) =>
  node.roofType !== 'conical' || !getConicalRoofCoverage(node).fullCircle

function segmentValue(
  node: RoofSegmentNode,
  key: string,
  context: ParametricTargetContext,
): unknown {
  const unit = context.display?.unit ?? 'metric'
  // Both overhangs in plan, past the walls' outside faces; the node keeps the eaves' along the slope.
  const overhang = (axis: 'x' | 'z') => getRoofSegmentDeckReach(node)[axis] - node.wallThickness / 2
  switch (key) {
    case 'autoRidgeVent':
      return isAutoRidgeVentEnabled(node, context.sceneApi.nodes())
    case 'autoGutter':
      return isAutoGutterEnabled(node, context.sceneApi.nodes())
    case 'diameter':
      return node.width
    case 'clipped':
      return !getConicalRoofCoverage(node).fullCircle
    case 'startAngle':
      return getConicalRoofCoverage(node).startAngle
    case 'arcAngle':
      return Math.abs(getConicalRoofCoverage(node).sweepAngle)
    case 'rise':
      return getActiveRoofHeight(node)
    case 'barrelSegments':
      return node.barrelSegments ?? 12
    case 'pitchPreset': {
      const preset = PITCH_PRESETS.find(({ deg }) => Math.abs(deg - node.pitch) < 0.01)
      return preset ? String(preset.deg) : null
    }
    case 'dutchWaistLengthRatio':
    case 'dutchTopRakeThickness':
    case 'dutchGabletRake':
      return node[key] ?? ROOF_SHAPE_DEFAULTS[key]
    case 'eaveOverhang':
      return overhang('z')
    case 'endOverhang':
    case 'gableOverhang':
      return overhang('x')
    case 'eaveCut':
      return node.eaveCut ?? 'plumb'
    case 'fascia':
      return node.fascia ?? false
    case 'fasciaHeight':
      return node.fasciaHeight ?? roofSegmentEaveProfile(node).fascia.height
    case 'layersPreset':
      return roofBuildUpPresetValue(node.buildUp)
    case 'deckDepth':
      return formatLayerDepth(node.deckThickness, unit)
    case 'coveringDepth':
      return formatLayerDepth(node.shingleThickness, unit)
  }
  if (key.startsWith('drawn.'))
    return layerSetReadouts(LAYERS.roof, roofBuildUpOfDeck(node.deckThickness), context).find(
      (row) => `drawn.${row.key}` === key,
    )?.value
  return (
    glazingFieldValue(node, key, context) ??
    layerFieldValue(LAYERS.roof, node.buildUp, key, context) ??
    (node as Record<string, unknown>)[key]
  )
}

/** The stored fields an edit writes on the segment; null for one that is not a plain field edit. */
export function segmentInspectorPatch(
  node: RoofSegmentNode,
  patch: ParamValues,
  context: Pick<ParametricTargetContext, 'display' | 'view'>,
): Partial<RoofSegmentNode> | null {
  const [key] = Object.keys(patch)
  if (!key || glazingPanelView(patch)) return null
  const value = patch[key]
  switch (key) {
    case 'roofType':
    case 'autoRidgeVent':
    case 'autoGutter':
      return null
    case 'diameter':
      return { width: Number(value), depth: Number(value) }
    case 'clipped':
      return { conicalFullCircle: !value }
    case 'startAngle':
      return { conicalStartAngle: Number(value) }
    case 'arcAngle':
      return {
        conicalSweepAngle:
          (Math.sign(getConicalRoofCoverage(node).sweepAngle) || 1) * Number(value),
      }
    case 'rise':
      return { barrelRise: Math.max(0.01, Math.min(node.depth / 2, Number(value))) }
    case 'barrelSegments':
      return { barrelSegments: Math.round(Number(value)) }
    case 'eaveOverhang':
      return { overhang: Number(value) / getSegmentSlopeFrame(node).cosTheta }
    case 'endOverhang':
      return { overhang: Number(value) }
    case 'layersPreset':
      return roofBuildUpPresetPatch(String(value))
  }
  const glazing = glazingPatch(node, patch, context)
  if (glazing) return glazing
  if (key.startsWith('layers.')) {
    const buildUp = editedLayers(LAYERS.roof, node.buildUp, patch, context)
    return buildUp && roofBuildUpPatch(buildUp)
  }
  return patch as Partial<RoofSegmentNode>
}

/** What another form changes besides its name: a cone is round and drains by itself. */
function roofTypePatch(node: RoofSegmentNode, roofType: RoofType): Partial<RoofSegmentNode> {
  if (roofType === 'conical')
    return {
      roofType,
      depth: node.width,
      rotation: 0,
      trim: EMPTY_TRIM,
      conicalFullCircle: true,
      metadata: { ...metadataOf(node), autoGutter: false, autoRidgeVent: false },
    }
  // A well-formed gablet, whatever the last form left behind.
  if (roofType === 'dutch')
    return {
      roofType,
      dutchHipWidthRatio: ROOF_SHAPE_DEFAULTS.dutchHipWidthRatio,
      dutchHipHeightRatio: ROOF_SHAPE_DEFAULTS.dutchHipHeightRatio,
      dutchWaistLengthRatio: ROOF_SHAPE_DEFAULTS.dutchWaistLengthRatio,
      dutchGabletRake: ROOF_SHAPE_DEFAULTS.dutchGabletRake,
      dutchTopRakeThickness: ROOF_SHAPE_DEFAULTS.dutchTopRakeThickness,
    }
  return { roofType }
}

function commitSegmentEdit(
  node: RoofSegmentNode,
  patch: ParamValues,
  context: ParametricTargetContext,
): void {
  const id = node.id as AnyNodeId
  const pick = glazingPanelView(patch)
  if (pick) {
    context.setView?.(pick)
    return
  }
  const { sceneApi } = context
  const vents = () => defaultVentIds(node, sceneApi.nodes() as Nodes)
  if ('roofType' in patch) {
    const roofType = patch.roofType as RoofType
    commitSeatedRoofEdit(
      [{ id, data: roofTypePatch(node, roofType) }],
      id,
      roofType === 'conical' ? vents() : [],
    )
    return
  }
  if ('autoGutter' in patch || 'autoRidgeVent' in patch) {
    const update = [
      { id, data: { metadata: { ...metadataOf(node), ...patch } } as Partial<AnyNode> },
    ]
    const own = 'autoRidgeVent' in patch ? vents() : []
    const made = patch.autoRidgeVent && !own.length ? createDefaultRidgeVentsForSegment(node) : []
    const nodes = sceneApi.nodes()
    const type = made.length
      ? roofVentType('ridge-vent', (key) => nodes[key], queryNodes(nodes, { type: 'element-type' }))
      : undefined
    sceneApi.applyChanges!({
      update,
      create: [
        ...(type && !nodes[type.id] ? [{ node: type }] : []),
        ...made.map((vent) => ({ node: { ...vent, typeId: type?.id }, parentId: id })),
      ],
      delete: patch.autoRidgeVent ? [] : own,
    })
    return
  }
  const data = segmentInspectorPatch(node, patch, context)
  // Reshaped or moved onto the walls that carry it, its roof goes to the level above them.
  if (data) commitSeatedRoofEdit([{ id, data }], id)
}

function segmentActions(
  node: RoofSegmentNode,
  { sceneApi }: ParametricTargetContext,
): ParamAction<RoofSegmentNode>[] {
  const write = (current: RoofSegmentNode, data: Partial<RoofSegmentNode>) =>
    commitSeatedRoofEdit([{ id: current.id as AnyNodeId, data }], current.id as AnyNodeId)
  return [
    ...(isFittedPlane(node) || isGlazedRoofSegment(node) || node.buildUp
      ? []
      : [
          {
            label: /* i18n */ {
              id: 'node.roofSegment.buildUpSection.editLayers',
              message: 'Edit layers',
            },
            onClick: (current: RoofSegmentNode) =>
              write(current, roofBuildUpPatch(roofBuildUpOfDeck(current.deckThickness))),
          },
        ]),
    ...(!isFittedPlane(node) &&
    node.buildUp &&
    layeredPlanes(node, sceneApi.nodes() as Nodes).length > 1
      ? [
          {
            label: /* i18n */ {
              id: 'node.roofSegment.buildUpSection.applyToAllPlanesOfThis',
              message: 'Apply to all planes of this roof',
            },
            onClick: (current: RoofSegmentNode) => {
              if (!current.buildUp) return
              const data = roofBuildUpPatch(current.buildUp)
              const planes = layeredPlanes(current, sceneApi.nodes() as Nodes)
              sceneApi.applyChanges!({
                update: planes.map(({ id }) => ({ id: id as AnyNodeId, data })),
              })
            },
          },
        ]
      : []),
    ...(canTurn(node)
      ? [...turnActions<RoofSegmentNode>((current, turned) => write(current, turned(current)))]
      : []),
    {
      label: /* i18n */ { id: 'node.roofSegment.panel.move', message: 'Move' },
      onClick: (current) => {
        triggerSFX('sfx:item-pick')
        useEditor.getState().setMovingNode(current)
      },
    },
  ]
}

/** One segment's rows; several selected at once share the static groups. */
export const roofSegmentTarget: ParametricTarget<RoofSegmentNode> = {
  groups: segmentGroups,
  value: segmentValue,
  preview: segmentInspectorPatch,
  commit: commitSegmentEdit,
  actions: segmentActions,
}
