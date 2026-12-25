import {
  type AnyNode,
  type AnyNodeId,
  cornerPair,
  fusesAtCorner,
  getWallCurveLength,
  isNativeWall,
  type MessageDescriptor,
  openingExteriorFace,
  openingHostFacing,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  resolveOpeningCasingHost,
  useInteractive,
  type WindowType,
  windowNearCornerEnd,
} from '@pascal-app/core'
import { isAgentRefusal } from '@pascal-app/core/agent-tools'
import {
  clampWindowToWall,
  cornerPartnerUpdates,
  cornerSideWidth,
  getWindowStyleOverrides,
  SHAPED_WINDOW_TYPES,
  SILLLESS_WINDOW_TYPES,
  unwrapCorner,
  WINDOW_STYLE_CHOICES,
  type WindowStyle,
  windowStylesOf,
  windowTakesStyle,
  windowTypeChange,
  wrapCorner,
} from '@pascal-app/core/building'
import { writeWindowChanges } from '@pascal-app/editor'
import {
  casingFields,
  equalShares,
  frameDepthFields,
  indexedKey,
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
  smallLength,
  withShare,
} from '../shared/opening-fields'
import { WINDOW_STYLE_MESSAGES, WINDOW_TYPE_MESSAGES } from '../shared/opening-labels'
import type { WindowNode } from './schema'
import { windowTypeOptions } from './type-options'

type Field = ParamField<ParamValues>
type Fields = (Field | false)[]
type Nodes = Readonly<Record<AnyNodeId, AnyNode>>

const MIN_SHUTTER_WIDTH = 0.15
const MIN_CORNER_SIDE = 0.1
// What is drawn for an inside sill without its own sizes (viewer window-system `addWindowDetails`).
const INSIDE_SILL = { depth: 0.06, thickness: 0.03, overhang: 0.015 }
const ROLLER_BOX_HEIGHT = { min: 0.12, max: 0.35, default: 0.18 }

// The declared slot defaults (packages/core/src/node-slots/window.ts), shown as "Default". The
// hardware and the sills follow the frame until they are painted.
const FRAME_FINISH_DEFAULT = 'library:preset-softwhite'
const SHUTTERS_FINISH_DEFAULT = 'library:preset-charcoal'

// What the viewer draws: the handle and hinges on these sashes, the per-sash grid in these types,
// neither on a corner window.
const SASH_HARDWARE_TYPES: ReadonlySet<WindowType> = new Set([
  'casement',
  'awning',
  'hopper',
  'tilt-turn',
])
const TRACK_TYPES: ReadonlySet<WindowType> = new Set(['sliding', 'single-hung', 'double-hung'])
const SASH_GRID_TYPES: ReadonlySet<WindowType> = new Set([...SASH_HARDWARE_TYPES, ...TRACK_TYPES])

const COMMON = {
  depth: /* i18n */ { id: 'node.window.panel.depth', message: 'Depth' },
  thickness: /* i18n */ { id: 'node.window.panel.thickness', message: 'Thickness' },
  overhang: /* i18n */ { id: 'node.window.panel.overhang', message: 'Overhang' },
  open: /* i18n */ { id: 'node.window.panel.open', message: 'Open' },
  width: /* i18n */ { id: 'node.window.panel.width', message: 'Width' },
  finish: /* i18n */ { id: 'node.window.panel.finish', message: 'Finish' },
  divider: /* i18n */ { id: 'node.window.panel.divider', message: 'Divider' },
  left: /* i18n */ { id: 'node.window.panel.left', message: 'Left' },
  right: /* i18n */ { id: 'node.window.panel.right', message: 'Right' },
} satisfies Record<string, MessageDescriptor>

const HINGES_SIDE: Field = {
  key: 'hingesSide',
  kind: 'enum',
  display: 'segmented',
  label: /* i18n */ { id: 'node.window.panel.hingesSide', message: 'Hinges side' },
  options: ['left', 'right'],
  optionLabels: { left: COMMON.left, right: COMMON.right },
}

/**
 * Which way a casement or awning sash without `openingDirection` opens today: toward the face it
 * was placed from (an awning hinged at the bottom the other way), read against the exterior face.
 */
function legacyOpeningDirection(node: WindowNode, nodes: Nodes): 'outward' | 'inward' {
  const exterior = (openingExteriorFace(node, nodes) === 'a' ? 1 : -1) * openingHostFacing(node)
  const placed = node.windowType === 'awning' && node.awningDirection === 'down' ? -1 : 1
  return placed * exterior > 0 ? 'outward' : 'inward'
}

/** How the window moves, which names its section. */
function operationLabel(type: WindowType): string {
  if (type === 'sliding') return 'Slide'
  if (TRACK_TYPES.has(type)) return 'Raise'
  if (type === 'tilt-turn') return 'Tilt and turn'
  if (type === 'casement') return 'Swing'
  return type === 'louvered' ? 'Slats' : 'Tilt'
}

function gridFields(node: WindowNode, sashes: boolean): Fields {
  const cells = (field: 'columnRatios' | 'rowRatios', letter: string): Field[] =>
    node[field].length > 1
      ? [
          ...node[field].map(
            (_, index): Field => ({
              ...shareOf(node[field].length),
              key: `${field}/${index}`,
              label: `${letter}${index + 1}`,
            }),
          ),
          {
            ...length(0.01, 3),
            key: field === 'columnRatios' ? 'columnDividerThickness' : 'rowDividerThickness',
            label: COMMON.divider,
            min: 0.005,
            max: 0.1,
            default: 0.03,
          },
        ]
      : []
  const count = (key: string, label: MessageDescriptor): Field => ({
    key,
    label,
    kind: 'number',
    min: 1,
    max: 8,
    step: 1,
    precision: 0,
  })
  return [
    sashes && {
      key: 'sashGrid',
      kind: 'boolean',
      label: /* i18n */ { id: 'node.window.panel.divideEachSash', message: 'Divide each sash' },
    },
    ...(sashes && !node.sashGrid
      ? []
      : [
          count('columns', /* i18n */ { id: 'node.window.panel.columns', message: 'Columns' }),
          count('rows', /* i18n */ { id: 'node.window.panel.rows', message: 'Rows' }),
          ...cells('columnRatios', 'C'),
          ...cells('rowRatios', 'R'),
        ]),
  ]
}

function operationFields(node: WindowNode, awning: boolean): Fields {
  const type = node.windowType
  const operates = TRACK_TYPES.has(type) || SASH_HARDWARE_TYPES.has(type) || type === 'louvered'
  return [
    awning && {
      key: 'awningDirection',
      kind: 'enum',
      display: 'segmented',
      options: ['up', 'down'],
      optionLabels: {
        up: /* i18n */ { id: 'node.window.panel.up', message: 'Up' },
        down: /* i18n */ { id: 'node.window.panel.down', message: 'Down' },
      },
    },
    type === 'casement' && {
      key: 'casementStyle',
      kind: 'enum',
      display: 'segmented',
      options: ['single', 'french'],
      optionLabels: {
        single: /* i18n */ { id: 'node.window.panel.single', message: 'Single' },
        french: /* i18n */ { id: 'node.window.panel.french', message: 'French' },
      },
    },
    type === 'tilt-turn' && {
      key: 'tiltTurnMode',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.window.panel.tiltTurnMode', message: 'Mode' },
      options: ['tilt', 'turn'],
      optionLabels: {
        tilt: /* i18n */ { id: 'node.window.panel.tiltTurnTilt', message: 'Tilt' },
        turn: /* i18n */ { id: 'node.window.panel.tiltTurnTurn', message: 'Turn' },
      },
    },
    ((type === 'casement' && (node.casementStyle ?? 'single') === 'single') ||
      (type === 'tilt-turn' && node.tiltTurnMode === 'turn')) &&
      HINGES_SIDE,
    // A saved window without the field keeps the way it opens today.
    (type === 'casement' || type === 'awning') && {
      key: 'openingDirection',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.window.panel.opens', message: 'Opens' },
      options: ['outward', 'inward'],
      optionLabels: {
        outward: /* i18n */ { id: 'node.window.panel.outward', message: 'Outward' },
        inward: /* i18n */ { id: 'node.window.panel.inward', message: 'Inward' },
      },
    },
    operates && { ...percent, key: 'operationState', label: COMMON.open },
  ]
}

function sillFields(node: WindowNode): Fields {
  const size = (key: string, label: MessageDescriptor, min: number, max?: number): Field => ({
    ...length(max === undefined ? 0.01 : 0.005, 3),
    key,
    label,
    min,
    max,
  })
  return [
    {
      key: 'sill',
      kind: 'boolean',
      label: /* i18n */ { id: 'node.window.panel.enableSill', message: 'Enable sill' },
    },
    ...(node.sill
      ? [
          size('sillDepth', COMMON.depth, 0),
          size('sillThickness', COMMON.thickness, 0),
          size('sillOverhang', COMMON.overhang, 0, 0.15),
        ]
      : []),
    {
      key: 'sillInterior',
      kind: 'boolean',
      label: /* i18n */ { id: 'node.window.panel.insideSill', message: 'Inside sill' },
    },
    ...(node.sillInterior
      ? [
          size('sillInteriorDepth', COMMON.depth, 0.02, 0.3),
          size('sillInteriorThickness', COMMON.thickness, 0.015, 0.05),
          size('sillInteriorOverhang', COMMON.overhang, 0, 0.15),
        ]
      : []),
    (node.sill || !!node.sillInterior) && {
      key: 'sillFinish',
      kind: 'material',
      paintRole: 'sill',
      fallback: node.slots?.frame ?? FRAME_FINISH_DEFAULT,
      label: COMMON.finish,
    },
  ]
}

function shutterFields(node: WindowNode, context: ParametricTargetContext): Fields {
  const shutters = (node.shutters ?? 'none') !== 'none'
  const roller = node.rollerShutter ?? 'none'
  return [
    {
      key: 'shutters',
      kind: 'enum',
      display: 'segmented',
      options: ['none', 'louvered', 'panel', 'board-batten'],
      optionLabels: {
        none: /* i18n */ { id: 'node.window.panel.shuttersNone', message: 'None' },
        louvered: /* i18n */ { id: 'node.window.panel.shuttersLouvered', message: 'Louvered' },
        panel: /* i18n */ { id: 'node.window.panel.shuttersPanel', message: 'Panel' },
        'board-batten': /* i18n */ {
          id: 'node.window.panel.shuttersBoardBatten',
          message: 'Board and batten',
        },
      },
    },
    shutters && {
      key: 'shutterSides',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.window.panel.shutterSides', message: 'Sides' },
      options: ['both', 'left', 'right'],
      optionLabels: {
        both: /* i18n */ { id: 'node.window.panel.shutterSidesBoth', message: 'Both' },
        left: COMMON.left,
        right: COMMON.right,
      },
    },
    shutters && {
      ...smallLength(context, 0.01, 0.5),
      key: 'shutterWidth',
      label: COMMON.width,
      min: MIN_SHUTTER_WIDTH,
      max: Math.max(node.width, MIN_SHUTTER_WIDTH),
    },
    // 0 % closed over the window, 100 % flat against the wall.
    shutters && { ...percent, key: 'shutterOpen', label: COMMON.open },
    {
      key: 'rollerShutter',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.window.panel.rollerShutter', message: 'Roller shutter' },
      options: ['none', 'box', 'concealed'],
      optionLabels: {
        none: /* i18n */ { id: 'node.window.panel.rollerShutterNone', message: 'None' },
        box: /* i18n */ { id: 'node.window.panel.rollerShutterBox', message: 'Box' },
        concealed: /* i18n */ {
          id: 'node.window.panel.rollerShutterConcealed',
          message: 'Concealed',
        },
      },
    },
    roller === 'box' && {
      ...length(0.01),
      ...ROLLER_BOX_HEIGHT,
      key: 'rollerShutterBoxHeight',
      label: /* i18n */ { id: 'node.window.panel.rollerShutterBoxHeight', message: 'Box height' },
    },
    roller !== 'none' && { ...percent, key: 'rollerShutterOpen', label: COMMON.open },
    // The shutters and the roller shutter's box, guides and slats share the slot.
    (shutters || roller !== 'none') && {
      key: 'shuttersFinish',
      kind: 'material',
      paintRole: 'shutters',
      fallback: SHUTTERS_FINISH_DEFAULT,
      label: COMMON.finish,
    },
  ]
}

function windowGroups(
  node: WindowNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes()
  const pair = cornerPair(nodes, node)
  const range = openingPositionRange(node, nodes)
  const position = openingGroup('Position', [
    !pair && {
      ...length(0.1),
      ...range.x,
      key: 'position/0',
      label: /* i18n */ { id: 'node.shared.openingPosition.along', message: 'Along the wall' },
    },
    {
      ...length(0.1),
      ...range.y,
      key: 'position/1',
      label: /* i18n */ {
        id: 'node.shared.openingPosition.centreHeight',
        message: 'Centre height',
      },
    },
  ])
  const corner = openingGroup(
    'Corner',
    pair
      ? [
          {
            ...length(0.05),
            key: 'width',
            min: MIN_CORNER_SIDE,
            max: getWallCurveLength(pair.wall),
            label: /* i18n */ { id: 'node.window.panel.thisSide', message: 'This side' },
          },
          {
            ...length(0.05),
            key: 'partnerWidth',
            min: MIN_CORNER_SIDE,
            max: getWallCurveLength(pair.partnerWall),
            label: /* i18n */ { id: 'node.window.panel.otherSide', message: 'Other side' },
          },
          // Only a fixed window's glass fuses; the other types' frames meet at the corner.
          fusesAtCorner(node) && {
            key: 'cornerPost',
            kind: 'enum',
            display: 'segmented',
            options: ['none', 'post'],
            optionLabels: {
              none: /* i18n */ { id: 'node.window.panel.fusedGlass', message: 'Fused glass' },
              post: /* i18n */ { id: 'node.window.panel.cornerPost', message: 'Corner post' },
            },
          },
        ]
      : [],
  )
  const casing = openingGroup('Casing', casingFields(node, context))
  // Built from a script: its params replace the frame's own fields.
  if (node.source) return [...position, ...corner, ...casing]

  const type = node.windowType
  const opening = node.openingKind === 'opening'
  const limits = openingSizeLimits(node, nodes)
  const shaped = SHAPED_WINDOW_TYPES.has(type)
  const awning = type === 'awning' || type === 'hopper'
  // Curved sashes take no grid: it is drawn in rectangular ones only.
  const sashes =
    !node.corner && SASH_GRID_TYPES.has(type) && (node.openingShape === 'rectangle' || !shaped)
  // Shutters hang where casing can: not on a curtain wall, a dormer or a script's unit; nor on a
  // roof's gable face or a corner window, where the second shutter has no wall beside it.
  const takesShutters =
    !opening &&
    !node.roofSegmentId &&
    !node.corner &&
    resolveOpeningCasingHost(node, nodes) !== null
  const shape = openingShapeFields(
    node,
    'openingCornerRadii',
    Math.min(node.width, node.height) / 2,
  )

  return [
    ...openingGroup('Type', [
      {
        key: 'openingKind',
        kind: 'enum',
        display: 'segmented',
        options: ['window', 'opening'],
        optionLabels: {
          window: /* i18n */ { id: 'node.window.panel.window', message: 'Window' },
          opening: /* i18n */ { id: 'node.window.panel.opening', message: 'Opening' },
        },
      },
    ]),
    ...openingGroup('Window type', [
      !opening && {
        key: 'windowType',
        kind: 'preset',
        presets: windowTypeOptions.map(({ value }) => ({
          id: value,
          label: WINDOW_TYPE_MESSAGES[value],
          patch: { windowType: value },
        })),
      },
    ]),
    ...openingGroup('Style', [
      !opening &&
        windowTakesStyle(type) && {
          key: 'style',
          kind: 'preset',
          presets: WINDOW_STYLE_CHOICES.map((id) => ({
            id,
            label: WINDOW_STYLE_MESSAGES[id],
            patch: { style: id },
          })),
        },
    ]),
    ...openingGroup('Dimensions', [
      !pair && {
        ...length(0.01),
        key: 'width',
        min: 0.01,
        max: limits.width,
        label: COMMON.width,
        ...limits.widthHint,
      },
      {
        ...length(0.01),
        key: 'height',
        min: 0.01,
        max: limits.height,
        label: /* i18n */ { id: 'node.window.panel.height', message: 'Height' },
        ...limits.hint,
      },
    ]),
    ...position,
    ...openingGroup(
      'Grid',
      !opening && (type === 'fixed' || sashes) ? gridFields(node, type !== 'fixed') : [],
    ),
    ...corner,
    ...openingGroup('Top shape', !opening && shaped ? shape : []),
    ...openingGroup('Opening shape', opening ? shape : []),
    ...openingGroup(operationLabel(type), opening ? [] : operationFields(node, awning)),
    ...openingGroup(
      'Frame',
      opening
        ? []
        : [
            { ...length(0.01, 3), key: 'frameThickness', min: 0, label: COMMON.thickness },
            ...frameDepthFields(node, context, { min: 0 }),
          ],
    ),
    ...openingGroup('Sill', !opening && !SILLLESS_WINDOW_TYPES.has(type) ? sillFields(node) : []),
    ...casing,
    ...openingGroup('Shutters', takesShutters ? shutterFields(node, context) : []),
    ...openingGroup(
      'Hardware',
      !opening && !node.corner && SASH_HARDWARE_TYPES.has(type)
        ? [
            {
              key: 'windowHandle',
              kind: 'boolean',
              default: true,
              label: /* i18n */ { id: 'node.window.panel.handle', message: 'Handle' },
            },
            {
              key: 'hardwareFinish',
              kind: 'material',
              paintRole: 'hardware',
              fallback: node.slots?.frame ?? FRAME_FINISH_DEFAULT,
              label: COMMON.finish,
            },
          ]
        : [],
    ),
  ]
}

/** A new size with the outline's own sizes kept inside it. */
function sized(node: WindowNode, data: Partial<WindowNode>): Partial<WindowNode> {
  const width = Math.max(data.width ?? node.width, 0)
  const height = Math.max(data.height ?? node.height, 0)
  if (node.openingShape === 'arch')
    return {
      ...data,
      archHeight: Math.min(Math.max(node.archHeight, 0.05), Math.max(height, 0.05)),
    }
  if (node.openingShape !== 'rounded') return data
  if (node.openingRadiusMode !== 'individual')
    return {
      ...data,
      cornerRadius: Math.min(Math.max(node.cornerRadius, 0), width / 2, height / 2),
    }
  const radii = node.openingCornerRadii.map((radius) => Math.max(radius, 0)) as [
    number,
    number,
    number,
    number,
  ]
  const [topLeft, topRight, bottomRight, bottomLeft] = radii
  const fit = (room: number, taken: number) => room / Math.max(taken, 1e-6)
  const scale = Math.min(
    1,
    fit(width, topLeft + topRight),
    fit(width, bottomLeft + bottomRight),
    fit(height, topLeft + bottomLeft),
    fit(height, topRight + bottomRight),
  )
  return {
    ...data,
    openingCornerRadii: radii.map((radius) => radius * scale) as typeof radii,
  }
}

/** The stored fields a row's value stands for. */
function windowPatch(node: WindowNode, patch: ParamValues, nodes: Nodes): Partial<WindowNode> {
  const [key, value] = Object.entries(patch)[0] ?? []
  if (key === undefined) return {}
  const entry = indexedKey(key)
  if (entry && (entry[0] === 'columnRatios' || entry[0] === 'rowRatios'))
    return { [entry[0]]: withShare(node[entry[0]], entry[1], Number(value) / 100) }
  switch (key) {
    case 'windowType': {
      const type = value as WindowType
      return {
        ...windowTypeChange(node, type),
        ...(type === 'awning'
          ? {
              awningDirection:
                node.windowType === 'hopper' ? 'down' : (node.awningDirection ?? 'up'),
            }
          : {}),
      }
    }
    case 'style':
      return getWindowStyleOverrides(value as WindowStyle)
    case 'width':
      return node.corner && cornerPair(nodes, node)
        ? (cornerSideWidth(nodes, node.id, Number(value)) ?? {})
        : sized(node, { width: Number(value) })
    case 'height': {
      const height = Number(value)
      const host = nodes[node.parentId as AnyNodeId]
      if (!isNativeWall(host)) return sized(node, { height })
      // A new height can put the head above the wall even when the old
      // centre was valid. Use the same vertical fit as placement.
      const [x, y, z] = node.position
      const { clampedY, fits } = clampWindowToWall(host, x, y, node.width, height, nodes)
      if (!fits) return {}
      return sized(node, {
        height,
        ...(y !== clampedY ? { position: [x, clampedY, z] as [number, number, number] } : {}),
      })
    }
    case 'partnerWidth':
      return {}
    case 'cornerPost':
      return node.corner ? { corner: { ...node.corner, post: value as 'none' | 'post' } } : {}
    case 'columns':
      return { columnRatios: equalShares(value) }
    case 'rows':
      return { rowRatios: equalShares(value) }
    case 'awningDirection':
      return { windowType: 'awning', awningDirection: value as WindowNode['awningDirection'] }
    case 'operationState':
    case 'shutterOpen':
    case 'rollerShutterOpen':
      return { [key]: Number(value) / 100 }
    case 'openingShape':
      return {
        openingShape: value as WindowNode['openingShape'],
        ...(value === 'rounded' && node.openingKind !== 'opening'
          ? {
              cornerRadius: Math.min(node.cornerRadius, node.width / 2, node.height / 2),
              sill: false,
            }
          : {}),
      }
    default:
      return openingFieldPatch(node, patch, nodes) as Partial<WindowNode>
  }
}

/**
 * Whether the window can wrap the corner it stands near: planned once for a scene, since looking
 * for a window waiting past the corner reads all of it. Any of its walls or windows may decide.
 */
let planned: { window: WindowNode; nodes: Nodes; wraps: boolean } | null = null
function canWrapCorner(nodes: Nodes, window: WindowNode): boolean {
  if (!windowNearCornerEnd(nodes, window)) return false
  if (planned?.window !== window || planned.nodes !== nodes)
    planned = { window, nodes, wraps: planWrap(nodes, window) !== null }
  return planned.wraps
}

function planWrap(nodes: Nodes, window: WindowNode) {
  try {
    return wrapCorner(nodes, window.id)
  } catch (error) {
    if (isAgentRefusal(error)) return null
    throw error
  }
}

export const windowInspector: ParametricTarget<WindowNode> = {
  groups: windowGroups,
  value(node, key, context) {
    const nodes = context.sceneApi.nodes()
    const entry = indexedKey(key)
    if (entry && (entry[0] === 'columnRatios' || entry[0] === 'rowRatios'))
      return node[entry[0]][entry[1]] === undefined
        ? undefined
        : sharePercent(node[entry[0]], entry[1])
    switch (key) {
      case 'openingKind':
        return node.openingKind ?? 'window'
      // A saved hopper reads as an awning hinged at the bottom.
      case 'windowType':
        return node.windowType === 'hopper' ? 'awning' : node.windowType
      case 'awningDirection':
        return node.windowType === 'hopper' ? 'down' : (node.awningDirection ?? 'up')
      case 'style':
        return windowStylesOf(node)[0] ?? null
      case 'columns':
        return node.columnRatios.length
      case 'rows':
        return node.rowRatios.length
      case 'partnerWidth':
        return cornerPair(nodes, node)?.partner.width
      case 'cornerPost':
        return node.corner?.post ?? 'none'
      case 'casementStyle':
        return node.casementStyle ?? 'single'
      case 'hingesSide':
        return node.hingesSide ?? 'left'
      case 'tiltTurnMode':
        return node.tiltTurnMode ?? 'tilt'
      case 'openingDirection':
        return node.openingDirection ?? legacyOpeningDirection(node, nodes)
      case 'operationState':
        return Math.round((node.operationState ?? 0) * 100)
      case 'shutterOpen':
      case 'rollerShutterOpen':
        return Math.round((node[key] ?? 1) * 100)
      case 'sillOverhang':
        return node.sillOverhang ?? node.sillDepth * 0.4
      case 'sillInteriorDepth':
        return node.sillInteriorDepth ?? INSIDE_SILL.depth
      case 'sillInteriorThickness':
        return node.sillInteriorThickness ?? INSIDE_SILL.thickness
      case 'sillInteriorOverhang':
        return node.sillInteriorOverhang ?? INSIDE_SILL.overhang
      case 'shutters':
      case 'rollerShutter':
        return node[key] ?? 'none'
      case 'shutterSides':
        return node.shutterSides ?? 'both'
      // One shutter per side shares the window's width; a single shutter covers all of it.
      case 'shutterWidth':
        return (
          node.shutterWidth ??
          ((node.shutterSides ?? 'both') === 'both' ? node.width / 2 : node.width)
        )
      case 'sillFinish':
        return node.slots?.sill
      case 'shuttersFinish':
        return node.slots?.shutters
      case 'hardwareFinish':
        return node.slots?.hardware
      default:
        return openingFieldValue(node, key, context)
    }
  },
  ...openingTarget<WindowNode>({
    edit: windowPatch,
    // What both sides of a corner window share changes on both, in one step.
    partner: (node, data, patch, nodes) => {
      const partnerId = node.corner?.partnerId as AnyNodeId | undefined
      if (!partnerId || !cornerPair(nodes, node)) return null
      const update =
        'partnerWidth' in patch
          ? cornerSideWidth(nodes, partnerId, Number(patch.partnerWidth))
          : {
              ...cornerPartnerUpdates(nodes, node.id, data),
              ...('frameDepth' in data ? { frameDepth: data.frameDepth } : {}),
            }
      return update && Object.keys(update).length ? [partnerId, update as Partial<AnyNode>] : null
    },
    opened: (node, data) => {
      const interactive = useInteractive.getState()
      for (const field of ['operationState', 'shutterOpen', 'rollerShutterOpen'] as const) {
        if (!(field in data)) continue
        interactive.cancelWindowAnimation(node.id, field)
        interactive.removeWindowOpenState(node.id, field)
        if (field !== 'operationState') interactive.removeMechanismPart(node.id, 'shutters')
      }
    },
  }),
  actions(node, { sceneApi }) {
    const nodes = sceneApi.nodes()
    if (cornerPair(nodes, node))
      return [
        {
          label: /* i18n */ { id: 'node.window.panel.unwrap', message: 'Unwrap' },
          onClick: (current) =>
            writeWindowChanges({
              create: null,
              updates: unwrapCorner(sceneApi.nodes(), current.id),
              remove: [],
            }),
        },
      ]
    if (!canWrapCorner(nodes, node)) return []
    return [
      {
        label: /* i18n */ { id: 'node.window.panel.wrapTheCorner', message: 'Wrap the corner' },
        onClick: (current) => {
          const plan = planWrap(sceneApi.nodes(), current)
          if (plan) writeWindowChanges({ ...plan, remove: [] })
        },
      },
    ] satisfies ParamAction<WindowNode>[]
  },
}
