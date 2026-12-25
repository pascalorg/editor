import {
  type AnyNode,
  type AnyNodeId,
  type CurtainGrid,
  type CurtainPanelType,
  type CurtainWallConfig,
  curtainGridPositions,
  formatFixed,
  getCurtainWallConfig,
  getEffectiveNode,
  getLinearUnitLabel,
  getWallCurveFrameAt,
  getWallCurveLength,
  getWallCurveStationAtPoint,
  getWallThickness,
  type MessageDescriptor,
  metersToLinearUnit,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  type SubTarget,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { openingGroup } from '../shared/opening-fields'
import { resolveWallOpeningCeiling } from '../shared/wall-opening-ceiling'
import { curtainPanelType } from './curtain-wall-layout'
import type { WallNode } from './schema'

// A curtain wall's rows, and its panels as parts of the wall a person picks on it: `wall#cell-2-1`
// is the third column's second row up.

type Nodes = Readonly<Record<AnyNodeId, AnyNode>>
type Field = ParamField<ParamValues>
const PREFIX = 'curtain/'
const GRID_LIMIT = 32

const INFILLS: Record<CurtainPanelType, MessageDescriptor> = {
  glass: /* i18n */ { id: 'node.wall.curtainWallPanel.glass', message: 'Glass' },
  solid: /* i18n */ { id: 'node.wall.curtainWallPanel.solid', message: 'Solid' },
  empty: /* i18n */ { id: 'node.wall.curtainWallPanel.empty', message: 'Empty' },
}
/** The panel choice that keeps what the wall gives it. */
const WALL_DEFAULT = 'default'

function curtainCells(wall: WallNode, nodes: Nodes) {
  const config = getCurtainWallConfig(wall)
  const xs = curtainGridPositions(getWallCurveLength(wall), config.columns)
  const ys = curtainGridPositions(resolveWallOpeningCeiling(wall, nodes, 0), config.rows)
  return { config, xs, ys, columns: xs.length - 1, rows: ys.length - 1 }
}

export const curtainCellId = (wallId: string, column: number, row: number) =>
  `${wallId}#cell-${column}-${row}`

export function curtainCellOf(wall: WallNode, subId: string | null) {
  const match = subId?.startsWith(`${wall.id}#`) && /#cell-(\d+)-(\d+)$/.exec(subId)
  return match ? { column: Number(match[1]), row: Number(match[2]) } : null
}

const chordFrame = (wall: WallNode) => {
  const angle = Math.atan2(wall.end[1] - wall.start[1], wall.end[0] - wall.start[0])
  return { cos: Math.cos(angle), sin: Math.sin(angle) }
}

export const curtainCellTarget: SubTarget<WallNode> = {
  at(wall, [x, y, z], nodes) {
    if (wall.wallType !== 'curtain') return null
    const { cos, sin } = chordFrame(wall)
    const { xs, ys } = curtainCells(wall, nodes)
    const along =
      getWallCurveStationAtPoint(wall, [
        wall.start[0] + x * cos - z * sin,
        wall.start[1] + x * sin + z * cos,
      ]) * getWallCurveLength(wall)
    const cell = (edges: readonly number[], at: number) =>
      edges.findIndex(
        (edge, index) => index < edges.length - 1 && at >= edge && at <= edges[index + 1]!,
      )
    const [column, row] = [cell(xs, along), cell(ys, y)]
    return column < 0 || row < 0 ? null : curtainCellId(wall.id, column, row)
  },
  valid(wall, subId, nodes) {
    const cell = wall.wallType === 'curtain' ? curtainCellOf(wall, subId) : null
    if (!cell) return false
    const { columns, rows } = curtainCells(wall, nodes)
    return cell.column < columns && cell.row < rows
  },
  beside(wall, subId, { right, up }, nodes) {
    const { column, row } = curtainCellOf(wall, subId) ?? { column: 0, row: 0 }
    const { columns, rows } = curtainCells(wall, nodes)
    const within = (index: number, count: number) => Math.max(0, Math.min(count - 1, index))
    return curtainCellId(wall.id, within(column + right, columns), within(row + up, rows))
  },
  outline(wall, subId, nodes) {
    const cell = curtainCellOf(wall, subId)
    const { xs, ys } = curtainCells(wall, nodes)
    const { cos, sin } = chordFrame(wall)
    const length = getWallCurveLength(wall)
    const [left, right] = [xs[cell?.column ?? 0] ?? 0, xs[(cell?.column ?? 0) + 1] ?? 0]
    const offset = getWallThickness(wall) / 2 + 0.005
    const edge = (y: number) =>
      Array.from({ length: 25 }, (_, step): [number, number, number] => {
        const frame = getWallCurveFrameAt(wall, (left + ((right - left) * step) / 24) / length)
        const dx = frame.point.x + frame.normal.x * offset - wall.start[0]
        const dz = frame.point.y + frame.normal.y * offset - wall.start[1]
        return [dx * cos + dz * sin, y, -dx * sin + dz * cos]
      })
    return [edge(ys[cell?.row ?? 0] ?? 0), edge(ys[(cell?.row ?? 0) + 1] ?? 0)]
  },
}

/** The panel a person is on, by number: another number picks that panel on the wall. */
function cellFields(wall: WallNode, nodes: Nodes, picked: boolean): Field[] {
  const { columns, rows } = curtainCells(wall, nodes)
  const number = { kind: 'number', min: 1, step: 1, precision: 0 } as const
  return [
    {
      ...number,
      key: 'cell/column',
      max: Math.max(1, columns),
      label: /* i18n */ { id: 'node.wall.curtainWallPanel.column', message: 'Column' },
    },
    {
      ...number,
      key: 'cell/row',
      max: Math.max(1, rows),
      label: /* i18n */ { id: 'node.wall.curtainWallPanel.row2', message: 'Row' },
      ...(picked
        ? {}
        : {
            hint: /* i18n */ {
              id: 'node.wall.curtain.pickAPanel',
              message:
                'Click a panel on the wall, or enter its column and row. Columns run from the wall start; rows count upward.',
            },
          }),
    },
  ]
}

export function curtainCellGroups(wall: WallNode, nodes: Nodes): ParamGroup<ParamValues>[] {
  return openingGroup('Panel', [
    ...cellFields(wall, nodes, true),
    {
      key: 'cell/infill',
      kind: 'enum',
      label: /* i18n */ { id: 'node.wall.curtainWallPanel.panelInfill', message: 'Panel infill' },
      options: [WALL_DEFAULT, ...Object.keys(INFILLS)],
      optionLabels: {
        ...INFILLS,
        [WALL_DEFAULT]: /* i18n */ {
          id: 'node.wall.curtain.followsTheWall',
          message: 'Follows the wall',
        },
      },
      hint: /* i18n */ {
        id: 'node.wall.curtainWallPanel.useTheDoorOrWindowTool',
        message: 'Use the Door or Window tool to add an opening through the wall.',
      },
    },
  ])
}

function gridSpacing(
  length: number,
  grid: CurtainGrid,
  vertical: boolean,
  { display }: ParametricTargetContext,
): ParamText {
  const positions = curtainGridPositions(length, grid)
  const spans = positions.slice(1).map((position, index) => position - positions[index]!)
  if (!spans.length) return /* i18n */ { id: 'node.wall.curtain.noPanels', message: 'No panels' }
  const unit = display?.unit ?? 'metric'
  const shown = (metres: number) =>
    formatFixed(metersToLinearUnit(metres, unit), 2, display?.locale)
  const [min, max] = [Math.min(...spans), Math.max(...spans)]
  const values = {
    count: spans.length,
    number: String(spans.length),
    spacing: `${shown(min)}${max - min > 0.005 ? `–${shown(max)}` : ''} ${getLinearUnitLabel(unit)}`,
  }
  return vertical
    ? /* i18n */ {
        id: 'node.wall.curtain.rowSpacing',
        message:
          '{count, plural, one {{number} row} other {{number} rows}} · {spacing} grid spacing',
        values,
      }
    : /* i18n */ {
        id: 'node.wall.curtain.columnSpacing',
        message:
          '{count, plural, one {{number} column} other {{number} columns}} · {spacing} grid spacing',
        values,
      }
}

function gridFields(
  axis: 'columns' | 'rows',
  length: number,
  grid: CurtainGrid,
  context: ParametricTargetContext,
): (Field | false)[] {
  const vertical = axis === 'rows'
  const key = (property: keyof CurtainGrid) => `${PREFIX}${axis}/${property}`
  const limited = grid.layout !== 'count' && length / grid.spacing > GRID_LIMIT
  return [
    {
      key: key('layout'),
      kind: 'enum',
      label: /* i18n */ { id: 'node.wall.curtainWallPanel.layout', message: 'Layout' },
      options: ['count', 'maximum-spacing', 'fixed-spacing'],
      optionLabels: {
        count: /* i18n */ { id: 'node.wall.curtainWallPanel.panelCount', message: 'Panel count' },
        'maximum-spacing': /* i18n */ {
          id: 'node.wall.curtainWallPanel.maximumSpacing',
          message: 'Maximum spacing',
        },
        'fixed-spacing': /* i18n */ {
          id: 'node.wall.curtainWallPanel.fixedSpacing',
          message: 'Fixed spacing',
        },
      },
      hint: gridSpacing(length, grid, vertical, context),
    },
    grid.layout === 'count'
      ? {
          key: key('count'),
          kind: 'number',
          min: 1,
          max: GRID_LIMIT,
          step: 1,
          precision: 0,
          label: /* i18n */ { id: 'node.wall.curtainWallPanel.panels', message: 'Panels' },
        }
      : {
          key: key('spacing'),
          kind: 'number',
          unit: 'm',
          min: 0.2,
          max: 100,
          step: 0.005,
          precision: 3,
          label: /* i18n */ { id: 'node.wall.curtainWallPanel.spacing', message: 'Spacing' },
          ...(limited
            ? {
                hint: /* i18n */ {
                  id: 'node.wall.curtainWallPanel.gridLimitedTo32PanelsPer',
                  message: 'Grid limited to 32 panels per axis. Spacing expands to fit this wall.',
                },
              }
            : {}),
        },
    grid.layout === 'fixed-spacing' && {
      key: key('alignment'),
      kind: 'enum',
      display: 'segmented',
      options: ['start', 'center', 'end'],
      optionLabels: {
        start: vertical
          ? /* i18n */ { id: 'node.wall.curtainWallPanel.bottom', message: 'Bottom' }
          : /* i18n */ { id: 'node.wall.curtainWallPanel.start', message: 'Start' },
        center: /* i18n */ { id: 'node.wall.curtainWallPanel.center', message: 'Center' },
        end: vertical
          ? /* i18n */ { id: 'node.wall.curtainWallPanel.top', message: 'Top' }
          : /* i18n */ { id: 'node.wall.curtainWallPanel.end', message: 'End' },
      },
    },
  ]
}

export function curtainGroups(
  wall: WallNode,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes()
  const { config, columns, rows } = curtainCells(wall, nodes)
  const imperial = context.display?.unit === 'imperial'
  const profile = (
    key: keyof CurtainWallConfig,
    label: MessageDescriptor,
    min: number,
    max: number,
    hint?: ParamText,
  ): Field => ({
    key: `${PREFIX}${key}`,
    kind: 'number',
    label,
    min,
    max,
    ...(imperial ? { unit: 'in', step: 0.0254 / 16 } : { unit: 'm', step: 0.001, precision: 4 }),
    ...(hint === undefined ? {} : { hint }),
  })
  const hidden = config.panels.filter(({ column, row }) => column >= columns || row >= rows).length
  const drawnThickness = Math.min(config.glassThickness, getWallThickness(wall) * 0.45)
  const glazed = Array.from({ length: columns }, (_, column) =>
    Array.from({ length: rows }, (_, row) => curtainPanelType(config, column, row, rows)),
  )
    .flat()
    .includes('glass')
  const painted = Boolean(wall.slots?.['curtain-glass'])
  return [
    ...openingGroup('Wall system', [
      {
        key: `${PREFIX}construction`,
        kind: 'enum',
        label: /* i18n */ {
          id: 'node.wall.curtainWallPanel.construction',
          message: 'Construction',
        },
        options: ['stick', 'unitized'],
        optionLabels: {
          stick: /* i18n */ { id: 'node.wall.curtainWallPanel.stickBuilt', message: 'Stick-built' },
          unitized: /* i18n */ { id: 'node.wall.curtainWallPanel.unitized', message: 'Unitized' },
        },
        hint:
          config.construction === 'unitized'
            ? /* i18n */ {
                id: 'node.wall.curtainWallPanel.separateFramedModulesWithJointsBetween',
                message: 'Separate framed modules with joints between units.',
              }
            : /* i18n */ {
                id: 'node.wall.curtainWallPanel.continuousMullionsAndTransomsAssembledAlong',
                message: 'Continuous mullions and transoms assembled along the wall.',
              },
      },
      {
        key: `${PREFIX}framing`,
        kind: 'enum',
        label: /* i18n */ { id: 'node.wall.curtainWallPanel.framing', message: 'Framing' },
        options: ['capped', 'vertical-caps', 'horizontal-caps', 'structural-glazing'],
        optionLabels: {
          capped: /* i18n */ {
            id: 'node.wall.curtainWallPanel.fullyCapped',
            message: 'Fully capped',
          },
          'vertical-caps': /* i18n */ {
            id: 'node.wall.curtainWallPanel.verticalCaps',
            message: 'Vertical caps',
          },
          'horizontal-caps': /* i18n */ {
            id: 'node.wall.curtainWallPanel.horizontalCaps',
            message: 'Horizontal caps',
          },
          'structural-glazing': /* i18n */ {
            id: 'node.wall.curtainWallPanel.structuralGlazing',
            message: 'Structural glazing',
          },
        },
        ...(config.framing === 'capped'
          ? {}
          : {
              hint: /* i18n */ {
                id: 'node.wall.curtainWallPanel.uncappedMembersSitBehindTheGlazing',
                message: 'Uncapped members sit behind the glazing.',
              },
            }),
      },
    ]),
    ...openingGroup(
      'Column layout',
      gridFields('columns', getWallCurveLength(wall), config.columns, context),
    ),
    ...openingGroup(
      'Row layout',
      gridFields('rows', resolveWallOpeningCeiling(wall, nodes, 0), config.rows, context),
    ),
    ...openingGroup('Frame dimensions', [
      profile(
        'mullionWidth',
        /* i18n */ {
          id: 'node.wall.curtainWallPanel.verticalFrameWidth',
          message: 'Vertical frame width',
        },
        0.01,
        0.3,
      ),
      profile(
        'transomWidth',
        /* i18n */ {
          id: 'node.wall.curtainWallPanel.horizontalFrameWidth',
          message: 'Horizontal frame width',
        },
        0.01,
        0.3,
      ),
      profile(
        'perimeterWidth',
        /* i18n */ {
          id: 'node.wall.curtainWallPanel.borderOpeningFrame',
          message: 'Border / opening frame',
        },
        0.01,
        0.3,
      ),
      (config.construction === 'unitized' || config.framing !== 'capped') &&
        profile(
          'jointWidth',
          config.construction === 'unitized'
            ? /* i18n */ {
                id: 'node.wall.curtainWallPanel.moduleJointWidth',
                message: 'Module joint width',
              }
            : /* i18n */ { id: 'node.wall.curtainWallPanel.glazingGap', message: 'Glazing gap' },
          0.002,
          0.05,
        ),
    ]),
    ...openingGroup('Panel infill', [
      {
        key: `${PREFIX}panelType`,
        kind: 'enum',
        label: /* i18n */ {
          id: 'node.wall.curtainWallPanel.defaultPanel',
          message: 'Default panel',
        },
        options: Object.keys(INFILLS),
        optionLabels: INFILLS,
      },
      {
        key: `${PREFIX}spandrel`,
        kind: 'enum',
        label: /* i18n */ { id: 'node.wall.curtainWallPanel.opaqueBand', message: 'Opaque band' },
        options: ['none', 'bottom', 'top'],
        optionLabels: {
          none: /* i18n */ { id: 'node.wall.curtainWallPanel.none', message: 'None' },
          bottom: /* i18n */ { id: 'node.wall.curtainWallPanel.bottomRow', message: 'Bottom row' },
          top: /* i18n */ { id: 'node.wall.curtainWallPanel.topRow', message: 'Top row' },
        },
        hint: /* i18n */ {
          id: 'node.wall.curtainWallPanel.opaqueBandsReplaceAFullRow',
          message:
            'Opaque bands replace a full row with solid panels. Apply their finish with the paint tool.',
        },
      },
      profile(
        'glassThickness',
        /* i18n */ {
          id: 'node.wall.curtainWallPanel.panelThickness',
          message: 'Panel thickness',
        },
        0.004,
        0.08,
        drawnThickness < config.glassThickness - 1e-6
          ? /* i18n */ {
              id: 'node.wall.curtainWallPanel.effectiveThicknessLimited',
              message: 'Effective thickness: {thickness}, limited by frame depth.',
              values: {
                thickness: imperial
                  ? `${formatFixed(drawnThickness / 0.0254, 3, context.display?.locale)} in`
                  : `${formatFixed(drawnThickness * 1000, 1, context.display?.locale)} mm`,
              },
            }
          : undefined,
      ),
    ]),
    ...openingGroup('Individual panels', [
      ...cellFields(wall, nodes, false),
      hidden > 0 && {
        key: `${PREFIX}hiddenPanels`,
        kind: 'list',
        items: [
          {
            key: `${wall.id}/hidden-panels`,
            label: /* i18n */ {
              id: 'node.wall.curtain.panelsOutsideTheGrid',
              message: 'Panels outside this grid',
            },
            detail: /* i18n */ {
              id: 'node.wall.curtainWallPanel.hiddenCustomPanelCount',
              message:
                '{length, plural, one {{number} custom panel is outside this grid. It returns if the grid expands.} other {{number} custom panels are outside this grid. They return if the grid expands.}}',
              values: { length: hidden, number: String(hidden) },
            },
            onRemove: () => {
              const live = context.sceneApi.get<WallNode>(wall.id as AnyNodeId)
              if (!live) return
              const now = curtainCells(live, context.sceneApi.nodes())
              context.sceneApi.update(live.id as AnyNodeId, {
                curtainWall: {
                  ...now.config,
                  panels: now.config.panels.filter(
                    ({ column, row }) => column < now.columns && row < now.rows,
                  ),
                },
              })
            },
          },
        ],
      },
    ]),
    ...openingGroup(
      'Glass appearance',
      !glazed
        ? []
        : painted
          ? [
              {
                key: `${PREFIX}glassSource`,
                kind: 'enum',
                display: 'segmented',
                options: ['painted', 'settings'],
                optionLabels: {
                  painted: /* i18n */ { id: 'node.wall.curtain.painted', message: 'Painted' },
                  settings: /* i18n */ {
                    id: 'node.wall.curtain.glassSettings',
                    message: 'Glass settings',
                  },
                },
                hint: /* i18n */ {
                  id: 'node.wall.curtainWallPanel.glassAppearanceIsControlledByThe',
                  message: 'Glass appearance is controlled by the paint tool.',
                },
              },
            ]
          : [
              {
                key: `${PREFIX}glassOpacity`,
                kind: 'number',
                unit: '%',
                min: 5,
                max: 100,
                step: 5,
                precision: 0,
                label: /* i18n */ { id: 'node.wall.curtainWallPanel.opacity', message: 'Opacity' },
              },
              {
                key: `${PREFIX}glassRoughness`,
                kind: 'number',
                min: 0,
                max: 1,
                step: 0.05,
                label: /* i18n */ {
                  id: 'node.wall.curtainWallPanel.surfaceRoughness',
                  message: 'Surface roughness',
                },
                hint: /* i18n */ {
                  id: 'node.wall.curtainWallPanel.lowRoughnessIsSmoothHighRoughness',
                  message:
                    'Low roughness is smooth; high roughness gives a matte surface in rendered shading.',
                },
              },
              {
                key: `${PREFIX}glassColor`,
                kind: 'color',
                label: /* i18n */ {
                  id: 'node.wall.curtainWallPanel.glassTint',
                  message: 'Glass tint',
                },
              },
            ],
    ),
  ]
}

export function curtainFieldValue(
  wall: WallNode,
  key: string,
  { subId }: ParametricTargetContext,
): unknown {
  const config = getCurtainWallConfig(wall)
  if (key.startsWith('cell/')) {
    const { column, row } = curtainCellOf(wall, subId) ?? { column: 0, row: 0 }
    if (key === 'cell/column') return column + 1
    if (key === 'cell/row') return row + 1
    return (
      config.panels.find((panel) => panel.column === column && panel.row === row)?.type ??
      WALL_DEFAULT
    )
  }
  if (!key.startsWith(PREFIX)) return undefined
  const [field, property] = key.slice(PREFIX.length).split('/')
  if (field === 'glassSource') return 'painted'
  if (field === 'glassOpacity') return Math.round(config.glassOpacity * 100)
  const value = config[field as keyof CurtainWallConfig]
  return property ? (value as unknown as Record<string, unknown>)[property] : value
}

/** The stored fields of a curtain row; null for a key that is not one, or that only picks a panel. */
export function curtainFieldPatch(
  wall: WallNode,
  key: string,
  value: unknown,
  { subId }: ParametricTargetContext,
): Partial<WallNode> | null {
  const config = getCurtainWallConfig(getEffectiveNode(wall))
  const set = (patch: Partial<CurtainWallConfig>) => ({ curtainWall: { ...config, ...patch } })
  if (key === 'cell/infill') {
    const cell = curtainCellOf(wall, subId)
    if (!cell) return null
    const others = config.panels.filter(
      ({ column, row }) => column !== cell.column || row !== cell.row,
    )
    return set({
      panels:
        value === WALL_DEFAULT ? others : [...others, { ...cell, type: value as CurtainPanelType }],
    })
  }
  if (!key.startsWith(PREFIX)) return null
  const [field, property] = key.slice(PREFIX.length).split('/')
  if (field === 'glassSource') {
    if (value !== 'settings') return null
    const { 'curtain-glass': _painted, ...slots } = wall.slots ?? {}
    return { slots }
  }
  if (field === 'glassOpacity') return set({ glassOpacity: Number(value) / 100 })
  if (!property) return set({ [field!]: value })
  const grid = config[field as 'columns' | 'rows']
  return set({
    [field!]: { ...grid, [property]: property === 'count' ? Math.round(Number(value)) : value },
  })
}

/** A typed or dragged column or row picks that panel on the wall. */
export function pickCurtainCell(wall: WallNode, key: string, value: unknown, subId: string | null) {
  const cell = curtainCellOf(wall, subId) ?? { column: 0, row: 0 }
  const index = Math.max(0, Math.round(Number(value)) - 1)
  const next = key === 'cell/column' ? { ...cell, column: index } : { ...cell, row: index }
  useViewer.getState().setSelection({
    selectedIds: [wall.id],
    selectedSubId: curtainCellId(wall.id, next.column, next.row),
  })
}
