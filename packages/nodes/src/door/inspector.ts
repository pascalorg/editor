import {
  type AnyNodeId,
  type DoorHandleStyle,
  type DoorSlidingStyle,
  doorFloorGuide,
  doorHandleStyle,
  doorMounting,
  doorMountingOffset,
  doorMountingOverlap,
  doorOperatorHeight,
  doorSlidingLeafCount,
  formatLinearMeasurement,
  getDoorClearSpan,
  isOutboardSlidingStyle,
  type MessageDescriptor,
  openingFitsWall,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  SLIDING_LEAF_LAP,
  useInteractive,
} from '@pascal-app/core'
import {
  DOOR_STYLES,
  doorStyleLook,
  doorStylesOf,
  doorTypeChange,
  scaleHandleHeight,
  slideDirectionChange,
  slidingStyleChange,
} from '@pascal-app/core/building'
import {
  casingFields,
  equalShares,
  frameDepthFields,
  length,
  openingFieldPatch,
  openingFieldValue,
  openingGroup,
  openingPositionRange,
  openingShapeFields,
  openingSizeLimits,
  openingTarget,
  percent,
  shareOf,
  sharePercent,
  withShare,
} from '../shared/opening-fields'
import { DOOR_STYLE_MESSAGES } from '../shared/opening-labels'
import { withRoomOnWall } from './layout-fit'
import type { DoorNode } from './schema'
import { hingesSidePatch } from './swing'

type Field = ParamField<ParamValues>
type Segment = DoorNode['segments'][number]

const DOOR_TYPES: Record<DoorNode['doorType'], MessageDescriptor> = {
  hinged: /* i18n */ { id: 'node.door.type.hinged', message: 'Hinged' },
  double: /* i18n */ { id: 'node.door.type.double', message: 'Double' },
  french: /* i18n */ { id: 'node.door.type.french', message: 'French' },
  folding: /* i18n */ { id: 'node.door.type.folding', message: 'Folding' },
  pocket: /* i18n */ { id: 'node.door.type.pocket', message: 'Pocket' },
  barn: /* i18n */ { id: 'node.door.type.barn', message: 'Barn' },
  sliding: /* i18n */ { id: 'node.door.type.sliding', message: 'Sliding' },
  'garage-sectional': /* i18n */ { id: 'node.door.type.garageSectional', message: 'Sectional' },
  'garage-rollup': /* i18n */ { id: 'node.door.type.garageRollup', message: 'Roll-up' },
  'garage-tiltup': /* i18n */ { id: 'node.door.type.garageTiltup', message: 'Tilt-up' },
}

const HANDLE_STYLES: Record<DoorHandleStyle, MessageDescriptor> = {
  lever: /* i18n */ { id: 'node.door.panel.handleLever', message: 'Lever' },
  'lever-curved': /* i18n */ { id: 'node.door.panel.handleLeverCurved', message: 'Curved lever' },
  knob: /* i18n */ { id: 'node.door.panel.handleKnob', message: 'Knob' },
  bar: /* i18n */ { id: 'node.door.panel.handleBar', message: 'Bar' },
  plate: /* i18n */ { id: 'node.door.panel.handlePlate', message: 'Plate' },
}

const HEIGHT_LABEL: MessageDescriptor = /* i18n */ {
  id: 'node.door.panel.height',
  message: 'Height',
}
const LEFT_RIGHT = {
  left: /* i18n */ { id: 'node.door.panel.left', message: 'Left' },
  right: /* i18n */ { id: 'node.door.panel.right', message: 'Right' },
}

// The leaf profile clamps a raised or recessed field to 12 mm (viewer door/leaf-profile.ts); below
// zero the field is recessed.
const PANEL_DEPTH_MAX = 0.012
// Fixed lights beside and above a swing door's leaf, or an automatic sliding door's fixed panels;
// 0 is none.
const SIDELIGHT_MAX = 0.6
// The hardware slot's declared default (packages/core/src/node-slots/door.ts), shown as "Default".
const HARDWARE_FINISH_DEFAULT = 'library:metal-chrome'

const isGarage = (node: DoorNode) =>
  node.doorCategory === 'garage' || node.doorType.startsWith('garage-')

/** Single, bi-parting and telescopic leaves park out of the opening, behind the fixed side panels. */
const isOutboardSliding = (node: DoorNode) =>
  node.doorType === 'sliding' && isOutboardSlidingStyle(node.slidingStyle)

// The Layout row names the side an automatic sliding door's leaves part from; its Panels row, how
// many: one leaf single or bi-parting per side, more telescopic (core door-sliding leaf counts).
const AUTOMATIC_PANEL_COUNTS = { single: [1, 2, 3], 'bi-parting': [2, 4, 6] } as const
type AutomaticLayout = keyof typeof AUTOMATIC_PANEL_COUNTS

const slidingLayout = (style: DoorSlidingStyle = 'patio') =>
  style === 'telescopic' ? 'single' : style === 'telescopic-bi-parting' ? 'bi-parting' : style

const automaticStyle = (layout: AutomaticLayout, leafCount: number): DoorSlidingStyle =>
  layout === 'single'
    ? leafCount === 1
      ? 'single'
      : 'telescopic'
    : leafCount === 2
      ? 'bi-parting'
      : 'telescopic-bi-parting'

const segmentKey = (index: number, property: string) => `segments/${index}/${property}`

const NEW_SEGMENT: Segment = {
  type: 'panel',
  heightRatio: 1,
  columnRatios: [1],
  dividerThickness: 0.03,
  panelDepth: 0.01,
  panelInset: 0.04,
}

/** One segment of the leaf: what fills it, its share of the height, and its own columns. */
function segmentFields(segment: Segment, index: number, count: number): Field[] {
  const key = (property: string) => segmentKey(index, property)
  const columns = segment.columnRatios
  return [
    {
      key: key('type'),
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ {
        id: 'node.segmentNumber',
        message: 'Segment {number}',
        values: { number: index + 1 },
      },
      options: ['panel', 'glass', 'empty'],
      optionLabels: {
        panel: /* i18n */ { id: 'node.door.panel.panel', message: 'Panel' },
        glass: /* i18n */ { id: 'node.door.panel.glass', message: 'Glass' },
        empty: /* i18n */ { id: 'node.door.panel.empty', message: 'Empty' },
      },
    },
    ...(count > 1 ? [{ ...shareOf(count), key: key('height'), label: HEIGHT_LABEL }] : []),
    {
      key: key('columns'),
      kind: 'number',
      min: 1,
      max: 8,
      step: 1,
      precision: 0,
      label: /* i18n */ { id: 'node.door.panel.columns', message: 'Columns' },
    },
    ...(columns.length > 1
      ? [
          ...columns.map(
            (_, column): Field => ({
              ...shareOf(columns.length),
              key: key(`column/${column}`),
              label: `C${column + 1}`,
            }),
          ),
          {
            ...length(0.005, 3),
            key: key('dividerThickness'),
            min: 0.005,
            max: 0.1,
            label: /* i18n */ { id: 'node.door.panel.divider', message: 'Divider' },
          } satisfies Field,
        ]
      : []),
    ...(segment.type === 'panel'
      ? ([
          {
            ...length(0.005, 3),
            key: key('panelInset'),
            min: 0,
            max: 0.1,
            label: /* i18n */ { id: 'node.door.panel.inset', message: 'Inset' },
          },
          {
            ...length(0.001, 3),
            key: key('panelDepth'),
            min: -PANEL_DEPTH_MAX,
            max: PANEL_DEPTH_MAX,
            label: /* i18n */ { id: 'node.door.panel.depth', message: 'Depth' },
          },
        ] satisfies Field[])
      : []),
  ]
}

function segmentPatch(node: DoorNode, path: string[], value: unknown): Partial<DoorNode> {
  const index = Number(path[1])
  const segment = node.segments[index]
  if (!segment) return {}
  const property = path[2]!
  if (property === 'height') {
    const heights = withShare(
      node.segments.map((entry) => entry.heightRatio),
      index,
      Number(value) / 100,
    )
    return {
      segments: node.segments.map((entry, i) => ({ ...entry, heightRatio: heights[i]! })),
    }
  }
  const data: Partial<Segment> =
    property === 'columns'
      ? { columnRatios: equalShares(value) }
      : property === 'column'
        ? { columnRatios: withShare(segment.columnRatios, Number(path[3]), Number(value) / 100) }
        : { [property]: value }
  return {
    segments: node.segments.map((entry, i) => (i === index ? { ...entry, ...data } : entry)),
  }
}

function segmentValue(node: DoorNode, path: string[]) {
  const segment = node.segments[Number(path[1])]
  if (!segment) return undefined
  if (path[2] === 'height')
    return sharePercent(
      node.segments.map((entry) => entry.heightRatio),
      Number(path[1]),
    )
  if (path[2] === 'columns') return segment.columnRatios.length
  if (path[2] === 'column') return sharePercent(segment.columnRatios, Number(path[3]))
  return segment[path[2] as keyof Segment]
}

function doorGroups(node: DoorNode, context: ParametricTargetContext): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes()
  const range = openingPositionRange(node, nodes)
  const position = openingGroup('Position', [
    {
      ...length(0.1),
      ...range.x,
      key: 'position/0',
      label: /* i18n */ { id: 'node.shared.openingPosition.along', message: 'Along the wall' },
    },
  ])
  const casing = openingGroup('Casing', casingFields(node, context))
  // Built from a script: its params replace the leaf's own fields.
  if (node.source) return [...position, ...casing]

  const limits = openingSizeLimits(node, nodes)
  const opening = node.openingKind === 'opening'
  const garage = isGarage(node)
  const typeAvailability = (doorType: DoorNode['doorType']) =>
    openingFitsWall({ ...node, ...doorTypeChange(node, doorType) } as DoorNode, nodes)
      ? undefined
      : /* i18n */ {
          id: 'node.door.panel.insufficientWall',
          message:
            'This door needs more space along the wall. Move it away from the end or choose a narrower type.',
        }
  const type = node.doorType
  const swings = !opening && ['hinged', 'double', 'french'].includes(type)
  const slides = !opening && ['pocket', 'barn', 'sliding'].includes(type)
  const folds = !opening && type === 'folding'
  const automatic = !opening && isOutboardSliding(node)
  const layout = slidingLayout(node.slidingStyle)
  // An automatic leaf parks behind its side panel, which may be as wide as the leaf and its lap.
  const sidelightMax = automatic ? node.width + SLIDING_LEAF_LAP : SIDELIGHT_MAX
  const maxHandle = Math.max(0.5, node.height - 0.1)
  const shape = openingShapeFields(node, 'openingTopRadii', Math.min(node.width / 2, node.height))
  const open = (key: string): Field => ({
    ...percent,
    key,
    label: /* i18n */ { id: 'node.door.panel.open', message: 'Open' },
  })
  const panels = (counts: readonly number[]): Field => ({
    key: 'panels',
    kind: 'enum',
    display: 'segmented',
    label: /* i18n */ { id: 'node.door.panel.panels', message: 'Panels' },
    options: counts.map(String),
    optionLabels: Object.fromEntries(counts.map((count) => [count, String(count)])),
  })
  const styles = doorStylesOf(node)
  const light = (
    side: 'left' | 'right' | null,
    key: 'sidelightLeft' | 'sidelightRight' | 'transomHeight',
    label: MessageDescriptor,
  ): Field => ({
    ...length(0.01),
    key,
    label,
    min: 0,
    max:
      side && limits.beside
        ? Math.min(sidelightMax, (node[key] ?? 0) + limits.beside[side])
        : side
          ? sidelightMax
          : SIDELIGHT_MAX,
    default: 0,
  })

  return [
    ...openingGroup('Type', [
      {
        key: 'mode',
        kind: 'enum',
        display: 'segmented',
        options: ['door', 'opening', 'garage'],
        optionLabels: {
          door: /* i18n */ { id: 'node.door.panel.door', message: 'Door' },
          opening: /* i18n */ { id: 'node.door.panel.opening', message: 'Opening' },
          garage: /* i18n */ { id: 'node.door.panel.garage', message: 'Garage' },
        },
      },
      !opening && {
        key: 'doorType',
        kind: 'preset',
        presets: (Object.keys(DOOR_TYPES) as DoorNode['doorType'][])
          .filter((id) => id.startsWith('garage-') === garage)
          .map((id) => ({
            id,
            label: DOOR_TYPES[id],
            patch: { doorType: id },
            unavailable: typeAvailability(id),
          })),
      },
    ]),
    ...openingGroup('Style', [
      !opening &&
        !garage && {
          key: 'style',
          kind: 'preset',
          presets: DOOR_STYLES.map((id) => ({
            id,
            label: DOOR_STYLE_MESSAGES[id],
            patch: { style: id },
          })),
        },
    ]),
    ...openingGroup('Dimensions', [
      {
        ...length(0.01),
        key: 'width',
        min: Math.min(0.5, limits.width ?? 0.5),
        max: Math.min(garage ? 6 : 3, limits.width ?? Number.POSITIVE_INFINITY),
        label: /* i18n */ { id: 'node.door.panel.width', message: 'Width' },
        ...limits.widthHint,
      },
      {
        ...length(0.01),
        key: 'height',
        min: Math.min(1, limits.height ?? 1),
        max: limits.height ?? 1000,
        label: HEIGHT_LABEL,
        ...limits.hint,
      },
      ...(swings || automatic
        ? [
            light(
              'left',
              'sidelightLeft',
              /* i18n */ {
                id: 'node.door.panel.leftSidelight',
                message: 'Left sidelight',
              },
            ),
            light(
              'right',
              'sidelightRight',
              /* i18n */ {
                id: 'node.door.panel.rightSidelight',
                message: 'Right sidelight',
              },
            ),
            light(
              null,
              'transomHeight',
              /* i18n */ {
                id: 'node.door.panel.transom',
                message: 'Transom',
              },
            ),
          ]
        : []),
    ]),
    ...position,
    ...openingGroup(
      'Segments',
      opening || garage
        ? []
        : [
            ...node.segments.flatMap((segment, index) =>
              segmentFields(segment, index, node.segments.length),
            ),
            node.segments.length > 1 && {
              key: 'segmentList',
              kind: 'list',
              items: node.segments.map((_, index) => ({
                key: `${node.id}/segments/${index}`,
                label: /* i18n */ {
                  id: 'node.segmentNumber',
                  message: 'Segment {number}',
                  values: { number: index + 1 },
                },
                onRemove: () => doorInspector.commit(node, { removeSegment: index }, context),
              })),
            },
            {
              ...length(0.005, 3),
              key: 'contentPadding/0',
              min: 0,
              max: 0.2,
              label: /* i18n */ {
                id: 'node.door.panel.leafBorderSides',
                message: 'Leaf border, sides',
              },
            },
            {
              ...length(0.005, 3),
              key: 'contentPadding/1',
              min: 0,
              max: 0.2,
              label: /* i18n */ {
                id: 'node.door.panel.leafBorderEnds',
                message: 'Leaf border, top and bottom',
              },
            },
          ],
      // Folded away while the leaf matches a style.
      styles.length === 0,
    ),
    ...openingGroup('Top shape', swings ? shape : []),
    ...openingGroup('Opening shape', opening ? shape : []),
    ...openingGroup(
      'Swing',
      swings
        ? [
            type === 'hinged' && {
              key: 'hingesSide',
              kind: 'enum',
              display: 'segmented',
              label: /* i18n */ { id: 'node.door.panel.hingesSide', message: 'Hinges side' },
              options: ['left', 'right'],
              optionLabels: LEFT_RIGHT,
            },
            {
              key: 'swingDirection',
              kind: 'enum',
              display: 'segmented',
              label: /* i18n */ { id: 'node.door.panel.direction', message: 'Direction' },
              options: ['inward', 'outward'],
              optionLabels: {
                inward: /* i18n */ { id: 'node.door.panel.inward', message: 'Inward' },
                outward: /* i18n */ { id: 'node.door.panel.outward', message: 'Outward' },
              },
            },
            {
              key: 'swingAngle',
              kind: 'number',
              unit: 'rad',
              min: 0,
              max: Math.PI / 2,
              step: Math.PI / 36,
              default: 0,
              label: /* i18n */ { id: 'node.door.panel.open', message: 'Open' },
            },
          ]
        : [],
    ),
    ...openingGroup('Fold', folds ? [panels([2, 4, 6, 8]), open('operationState')] : []),
    ...openingGroup(
      'Slide',
      slides
        ? [
            // Both sides of a bi-parting door move.
            !(type === 'sliding' && layout === 'bi-parting') && {
              key: 'slideDirection',
              kind: 'enum',
              display: 'segmented',
              label:
                type === 'pocket'
                  ? /* i18n */ { id: 'node.door.panel.pocket', message: 'Pocket' }
                  : type === 'barn'
                    ? /* i18n */ { id: 'node.door.panel.rail', message: 'Rail' }
                    : /* i18n */ { id: 'node.door.panel.panel', message: 'Panel' },
              options: ['left', 'right'],
              optionLabels: LEFT_RIGHT,
            },
            type === 'sliding' && {
              key: 'slidingStyle',
              kind: 'enum',
              display: 'segmented',
              label: /* i18n */ { id: 'node.door.panel.slidingLayout', message: 'Layout' },
              options: ['patio', 'bypass', 'single', 'bi-parting'],
              optionLabels: {
                patio: /* i18n */ { id: 'node.door.panel.slidingPatio', message: 'Patio' },
                bypass: /* i18n */ { id: 'node.door.panel.slidingBypass', message: 'Bypass' },
                single: /* i18n */ { id: 'node.door.panel.slidingSingle', message: 'Single' },
                'bi-parting': /* i18n */ {
                  id: 'node.door.panel.slidingBiParting',
                  message: 'Bi-parting',
                },
              },
            },
            type === 'sliding' &&
              panels(automatic ? AUTOMATIC_PANEL_COUNTS[layout as AutomaticLayout] : [2, 3, 4]),
            ...(automatic ? operatorFields(node) : []),
            open('operationState'),
            automatic && {
              key: 'clearWidth',
              kind: 'text',
              readOnly: true,
              label: /* i18n */ { id: 'node.door.panel.clearWidth', message: 'Clear width' },
            },
          ]
        : [],
    ),
    ...openingGroup(
      'Garage',
      !opening && garage
        ? [
            open('operationState'),
            type === 'garage-sectional' && {
              key: 'garagePanelCount',
              kind: 'number',
              min: 3,
              max: 8,
              step: 1,
              precision: 0,
              default: 4,
              label: /* i18n */ { id: 'node.door.panel.panels', message: 'Panels' },
            },
          ]
        : [],
    ),
    ...openingGroup(
      'Frame',
      opening
        ? []
        : [
            {
              ...length(0.01, 3),
              key: 'frameThickness',
              min: 0.01,
              max: 0.2,
              label: /* i18n */ { id: 'node.door.panel.thickness', message: 'Thickness' },
            },
            ...frameDepthFields(node, context, { min: 0.01, max: 0.5 }),
          ],
    ),
    ...openingGroup(
      'Threshold',
      swings
        ? [
            {
              key: 'threshold',
              kind: 'boolean',
              label: /* i18n */ {
                id: 'node.door.panel.enableThreshold',
                message: 'Enable threshold',
              },
            },
            node.threshold && {
              ...length(0.005, 3),
              key: 'thresholdHeight',
              min: 0.005,
              max: 0.1,
              label: HEIGHT_LABEL,
            },
          ]
        : [],
    ),
    ...casing,
    ...openingGroup('Hardware', [
      ...(swings || automatic
        ? ([
            {
              key: 'handle',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.door.panel.enableHandle', message: 'Enable handle' },
            },
            // An automatic door's handle is a flush pull on its leading leaves: no style to pick.
            swings &&
              node.handle && {
                key: 'handleStyle',
                kind: 'enum',
                display: 'segmented',
                label: /* i18n */ { id: 'node.door.panel.handleStyle', message: 'Style' },
                options: Object.keys(HANDLE_STYLES),
                optionLabels: HANDLE_STYLES,
              },
            node.handle && {
              ...length(0.05),
              key: 'handleHeight',
              min: 0.5,
              max: maxHandle,
              label: HEIGHT_LABEL,
            },
          ] satisfies (Field | false)[])
        : []),
      ...(swings
        ? ([
            {
              key: 'doorCloser',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.door.panel.doorCloser', message: 'Door closer' },
            },
            {
              key: 'panicBar',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.door.panel.panicBar', message: 'Panic bar' },
            },
            node.panicBar && {
              key: 'panicBarStyle',
              kind: 'enum',
              display: 'segmented',
              label: /* i18n */ { id: 'node.door.panel.panicBarStyle', message: 'Style' },
              options: ['crossbar', 'touchbar'],
              optionLabels: {
                crossbar: /* i18n */ { id: 'node.door.panel.crossbar', message: 'Crossbar' },
                touchbar: /* i18n */ { id: 'node.door.panel.touchbar', message: 'Touchbar' },
              },
            },
            node.panicBar && {
              key: 'panicBarRods',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.door.panel.latchRods', message: 'Latch rods' },
            },
            node.panicBar && {
              ...length(0.05),
              key: 'panicBarHeight',
              min: 0.5,
              max: maxHandle,
              label: /* i18n */ { id: 'node.door.panel.barHeight', message: 'Bar height' },
            },
          ] satisfies (Field | false)[])
        : []),
      // Every hardware part (handle, hinges, closer, pulls, rails) shares the one slot.
      (swings || slides || folds) && {
        key: 'hardwareFinish',
        kind: 'material',
        paintRole: 'hardware',
        fallback: HARDWARE_FINISH_DEFAULT,
        label: /* i18n */ { id: 'node.door.panel.finish', message: 'Finish' },
      },
    ]),
  ]
}

/** How an automatic sliding door is driven, mounted and guided. */
function operatorFields(node: DoorNode): Field[] {
  return [
    {
      key: 'operator',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.operator', message: 'Operator' },
      options: ['none', 'exposed', 'flush', 'hidden'],
      optionLabels: {
        none: /* i18n */ { id: 'node.door.panel.operatorNone', message: 'None' },
        exposed: /* i18n */ { id: 'node.door.panel.operatorExposed', message: 'Exposed' },
        flush: /* i18n */ { id: 'node.door.panel.operatorFlush', message: 'Flush' },
        hidden: /* i18n */ { id: 'node.door.panel.operatorHidden', message: 'Hidden' },
      },
    },
    ...(node.operator === 'exposed'
      ? [
          {
            ...length(0.01),
            key: 'operatorHeight',
            min: 0.05,
            max: 0.5,
            label: /* i18n */ { id: 'node.door.panel.operatorHeight', message: 'Operator height' },
          } satisfies Field,
        ]
      : []),
    {
      key: 'mounting',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.mounting', message: 'Mounting' },
      options: ['reveal', 'face'],
      optionLabels: {
        reveal: /* i18n */ { id: 'node.door.panel.mountingReveal', message: 'In the reveal' },
        face: /* i18n */ { id: 'node.door.panel.mountingFace', message: 'On the face' },
      },
    },
    ...(doorMounting(node) === 'face'
      ? ([
          {
            ...length(0.01),
            key: 'mountingOverlap',
            min: 0,
            max: 0.3,
            label: /* i18n */ { id: 'node.door.panel.mountingOverlap', message: 'Overlap' },
          },
          {
            ...length(0.01),
            key: 'mountingOffset',
            min: 0,
            max: 0.2,
            label: /* i18n */ { id: 'node.door.panel.mountingOffset', message: 'Offset from wall' },
          },
        ] satisfies Field[])
      : []),
    {
      key: 'floorGuide',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.door.panel.floorGuide', message: 'Floor guide' },
      options: ['pins', 'track', 'none'],
      optionLabels: {
        pins: /* i18n */ { id: 'node.door.panel.floorGuidePins', message: 'Pins' },
        track: /* i18n */ { id: 'node.door.panel.floorGuideTrack', message: 'Track' },
        none: /* i18n */ { id: 'node.door.panel.floorGuideNone', message: 'None' },
      },
    },
  ]
}

/** The stored fields a row's value stands for; null when the wall has no room for it. */
function doorPatch(
  node: DoorNode,
  patch: ParamValues,
  nodes: Parameters<typeof openingFieldPatch>[2],
): Partial<DoorNode> | null {
  const [key, value] = Object.entries(patch)[0] ?? []
  if (key === undefined) return {}
  const path = key.split('/')
  if (path[0] === 'segments') return segmentPatch(node, path, value)
  const swinging = { openingKind: 'door' } as const
  switch (key) {
    case 'mode':
      if (value === 'opening') return { openingKind: 'opening' }
      if ((value === 'garage') === isGarage(node)) return swinging
      return withRoomOnWall(
        node,
        {
          ...swinging,
          ...doorTypeChange(node, value === 'garage' ? 'garage-sectional' : 'hinged'),
        },
        nodes,
      )
    case 'doorType':
      return doorTypeChange(node, value as DoorNode['doorType'])
    case 'style':
      return doorStyleLook(value as (typeof DOOR_STYLES)[number])
    case 'addSegment':
      return { segments: [...node.segments, NEW_SEGMENT] }
    case 'removeSegment':
      return node.segments.length > 1
        ? { segments: node.segments.filter((_, index) => index !== value) }
        : {}
    case 'height': {
      const height = Number(value)
      return {
        height,
        // Its foot stays where it is: on its floor, whichever storey that is of.
        position: [
          node.position[0],
          node.position[1] + (height - node.height) / 2,
          node.position[2],
        ],
        handleHeight: scaleHandleHeight(node.handleHeight, node.height, height),
      }
    }
    case 'sidelightLeft':
    case 'sidelightRight':
    case 'transomHeight':
      return { [key]: Number(value) > 0 ? Number(value) : undefined }
    case 'hingesSide':
      return hingesSidePatch(value as 'left' | 'right')
    case 'slideDirection':
      return slideDirectionChange(node, value as DoorNode['slideDirection'])
    case 'slidingStyle':
      return value === slidingLayout(node.slidingStyle)
        ? {}
        : withRoomOnWall(node, slidingStyleChange(node, value as DoorSlidingStyle), nodes)
    case 'panels': {
      const leafCount = Number(value) as DoorNode['leafCount']
      if (!isOutboardSliding(node)) return { leafCount }
      const layout = slidingLayout(node.slidingStyle) as AutomaticLayout
      return withRoomOnWall(
        node,
        slidingStyleChange(node, automaticStyle(layout, leafCount), leafCount),
        nodes,
      )
    }
    case 'operator':
      return { operator: value === 'none' ? undefined : (value as DoorNode['operator']) }
    case 'operationState':
      return { operationState: Number(value) / 100 }
    case 'garagePanelCount':
      return { garagePanelCount: Math.round(Number(value)) }
    case 'openingShape':
      return {
        openingShape: value as DoorNode['openingShape'],
        ...(value === 'rounded'
          ? { cornerRadius: Math.min(node.cornerRadius, node.width / 2, node.height) }
          : {}),
      }
    default:
      return openingFieldPatch(node, patch, nodes) as Partial<DoorNode>
  }
}

export const doorInspector: ParametricTarget<DoorNode> = {
  groups: doorGroups,
  value(node, key, context) {
    const path = key.split('/')
    if (path[0] === 'segments') return segmentValue(node, path)
    switch (key) {
      case 'mode':
        return node.openingKind === 'opening' ? 'opening' : isGarage(node) ? 'garage' : 'door'
      case 'style':
        return doorStylesOf(node)[0] ?? null
      // What is drawn for each stored leaf count.
      case 'panels':
        if (isOutboardSliding(node)) return String(doorSlidingLeafCount(node))
        if (node.doorType === 'sliding') return String(Math.max(2, Math.min(4, node.leafCount)))
        return String(node.leafCount >= 6 ? node.leafCount : node.leafCount === 2 ? 2 : 4)
      case 'operationState':
        return Math.round((node.operationState ?? 0) * 100)
      case 'slideDirection':
        return node.slideDirection ?? 'left'
      case 'slidingStyle':
        return slidingLayout(node.slidingStyle)
      case 'operator':
        return node.operator ?? 'none'
      case 'operatorHeight':
        return doorOperatorHeight(node)
      case 'mounting':
        return doorMounting(node)
      case 'mountingOverlap':
        return doorMountingOverlap(node)
      case 'mountingOffset':
        return doorMountingOffset(node)
      case 'floorGuide':
        return doorFloorGuide(node)
      // What the leaves leave to walk through fully open, whatever the slider shows.
      case 'clearWidth': {
        const span = getDoorClearSpan(node)
        return formatLinearMeasurement(
          span ? span.right - span.left : 0,
          context.display?.unit ?? 'metric',
          context.display?.metricNotation,
        )
      }
      case 'handleStyle':
        return doorHandleStyle(node)
      case 'hardwareFinish':
        return node.slots?.hardware
      default:
        return openingFieldValue(node, key, context)
    }
  },
  ...openingTarget<DoorNode>({
    edit: doorPatch,
    opened: (node, data) => {
      // A door left open from the scene would hide the edit behind its live pose.
      if ('operationState' in data || 'swingAngle' in data || 'doorType' in data) {
        const interactive = useInteractive.getState()
        interactive.cancelDoorAnimation(node.id as AnyNodeId)
        interactive.removeDoorOpenState(node.id as AnyNodeId)
      }
    },
  }),
  actions(node, context) {
    if (node.source || node.openingKind === 'opening' || isGarage(node)) return []
    return [
      {
        label: /* i18n */ { id: 'node.door.panel.addSegment', message: '+ Add segment' },
        onClick: (current) => doorInspector.commit(current, { addSegment: true }, context),
      },
    ] satisfies ParamAction<DoorNode>[]
  },
}
