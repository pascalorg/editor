import {
  type CurtainGrid,
  getGlazedRoofLayout,
  getGlazedRoofPanelType,
  getRoofGlazing,
  isGlazedRoofSegment,
  type MessageDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  type RoofGlazing,
  type RoofSegmentNode,
  supportsRoofGlazing,
} from '@pascal-app/core'

// A glazed plane's grid, frame, glass and single panels as inspector fields.
// Keys are `glazing.<field>`, `glazing.<axis>.<field>` and `panel.<field>` for the panel shown.

type Context = Pick<ParametricTargetContext, 'display' | 'view'>
type PanelType = RoofGlazing['panelType']
type Measure = 'frameWidth' | 'frameDepth' | 'glassThickness'
const PREFIX = 'glazing.'
const DEFAULT = 'default'

const INFILL: Record<PanelType, MessageDescriptor> = {
  glass: /* i18n */ { id: 'node.roof.glazingControls.glass', message: 'Glass' },
  solid: /* i18n */ { id: 'node.roof.glazingControls.solid', message: 'Solid' },
  empty: /* i18n */ { id: 'node.roof.glazingControls.empty', message: 'Empty' },
}

const FACE_LABELS: Record<string, MessageDescriptor> = {
  front: /* i18n */ { id: 'node.roof.glazing.face.front', message: 'Front slope' },
  back: /* i18n */ { id: 'node.roof.glazing.face.back', message: 'Back slope' },
  slope: /* i18n */ { id: 'node.roof.glazing.face.slope', message: 'Shed slope' },
  'end-left': /* i18n */ { id: 'node.roof.glazing.face.endLeft', message: 'Left end' },
  'end-right': /* i18n */ { id: 'node.roof.glazing.face.endRight', message: 'Right end' },
}

const faceLabel = (id: string): ParamText =>
  id.startsWith('barrel-')
    ? /* i18n */ {
        id: 'node.roof.glazing.face.archBay',
        message: 'Arch bay {number}',
        values: { number: Number(id.slice(7)) + 1 },
      }
    : (FACE_LABELS[id] ?? id)

const metric = ({ display }: Context) => (display?.unit ?? 'metric') === 'metric'

/** The standard or glazed choice; a form glazing does not fit keeps what it has and says why. */
export function roofSystemField(node: RoofSegmentNode): ParamField<ParamValues> {
  const supported = supportsRoofGlazing(node)
  return {
    key: 'roofSystem',
    kind: 'enum',
    display: 'segmented',
    options: supported || isGlazedRoofSegment(node) ? ['standard', 'glazed'] : ['standard'],
    optionLabels: {
      standard: /* i18n */ { id: 'node.roof.glazingPanel.standard', message: 'Standard' },
      glazed: /* i18n */ { id: 'node.roof.glazingPanel.glazed', message: 'Glazed' },
    },
    ...(supported
      ? {}
      : {
          hint: /* i18n */ {
            id: 'node.roof.glazingPanel.glazingIsAvailableForGableStraight',
            message: 'Glazing is available for gable, straight shed, and barrel roofs.',
          },
        }),
  }
}

function gridFields(
  axis: 'across' | 'along',
  grid: CurtainGrid,
  hint: ParamText,
): ParamField<ParamValues>[] {
  const key = (field: keyof CurtainGrid) => `${PREFIX}${axis}.${field}`
  const layout: ParamField<ParamValues> = {
    key: key('layout'),
    kind: 'enum',
    label: /* i18n */ { id: 'node.roof.glazingControls.layout', message: 'Layout' },
    options: ['maximum-spacing', 'count', 'fixed-spacing'],
    optionLabels: {
      'maximum-spacing': /* i18n */ {
        id: 'node.roof.glazingControls.maximumSpacing',
        message: 'Maximum spacing',
      },
      count: /* i18n */ { id: 'node.roof.glazingControls.panelCount', message: 'Panel count' },
      'fixed-spacing': /* i18n */ {
        id: 'node.roof.glazingControls.fixedSpacing',
        message: 'Fixed spacing',
      },
    },
    hint,
  }
  if (grid.layout === 'count')
    return [
      layout,
      {
        key: key('count'),
        kind: 'number',
        label: /* i18n */ { id: 'node.roof.glazingControls.panels', message: 'Panels' },
        min: 1,
        max: 32,
        step: 1,
      },
    ]
  return [
    layout,
    {
      key: key('spacing'),
      kind: 'number',
      label:
        grid.layout === 'maximum-spacing'
          ? /* i18n */ { id: 'node.roof.glazingControls.maxSpacing', message: 'Max spacing' }
          : /* i18n */ { id: 'node.roof.glazingControls.spacing', message: 'Spacing' },
      unit: 'm',
      min: 0.2,
      max: 100,
      step: 0.05,
    },
    ...(grid.layout === 'fixed-spacing'
      ? [
          {
            key: key('alignment'),
            kind: 'enum',
            display: 'segmented',
            label: /* i18n */ { id: 'node.roof.glazingControls.alignment', message: 'Alignment' },
            options: ['start', 'center', 'end'],
            optionLabels: {
              start: /* i18n */ { id: 'node.roof.glazingControls.start', message: 'Start' },
              center: /* i18n */ { id: 'node.roof.glazingControls.center', message: 'Center' },
              end: /* i18n */ { id: 'node.roof.glazingControls.end', message: 'End' },
            },
          } as const,
        ]
      : []),
  ]
}

/** A thickness of a few millimetres, dragged in the unit it is sold in. */
const measure = (key: Measure, label: ParamText, context: Context): ParamField<ParamValues> => ({
  key: PREFIX + key,
  kind: 'number',
  label,
  ...(metric(context)
    ? { unit: 'mm', min: 1, step: 1, precision: 1 }
    : { unit: 'in', min: 0.001, step: 0.0254 / 16 }),
})

const percent = (
  key: 'glassOpacity' | 'glassRoughness',
  label: ParamText,
  min: number,
): ParamField<ParamValues> => ({
  key: PREFIX + key,
  kind: 'number',
  label,
  unit: '%',
  min,
  max: 100,
  step: 1,
})

/** The faces that hold a grid, and the panel of one of them the rows show. */
function shownPanel(node: RoofSegmentNode, view: Context['view']) {
  const layouts = getGlazedRoofLayout(node).filter(
    ({ face, across, along }) => face.polygon.length >= 3 && across.length > 1 && along.length > 1,
  )
  const layout = layouts.find((entry) => entry.face.id === view?.panelFace) ?? layouts[0]
  if (!layout) return null
  const columns = layout.across.length - 1
  const rows = layout.along.length - 1
  const pick = (value: unknown, count: number) =>
    Math.max(0, Math.min(typeof value === 'number' ? value : 0, count - 1))
  return {
    faces: layouts.map((entry) => entry.face.id),
    face: layout.face.id,
    columns,
    rows,
    column: pick(view?.panelColumn, columns),
    row: pick(view?.panelRow, rows),
  }
}
type ShownPanel = NonNullable<ReturnType<typeof shownPanel>>

const isShown = (shown: ShownPanel) => (panel: RoofGlazing['panels'][number]) =>
  panel.face === shown.face && panel.column === shown.column && panel.row === shown.row

function panelGroup(node: RoofSegmentNode, context: Context): ParamGroup<ParamValues>[] {
  const shown = shownPanel(node, context.view)
  if (!shown) return []
  const { faces, columns, rows } = shown
  return [
    {
      label: 'Individual panels',
      defaultExpanded: false,
      fields: [
        {
          key: 'panel.face',
          kind: 'enum',
          label: /* i18n */ {
            id: 'node.roof.glazingPanelEditor.roofFace',
            message: 'Roof face',
          },
          options: faces,
          optionLabels: Object.fromEntries(faces.map((face) => [face, faceLabel(face)])),
          hint: /* i18n */ {
            id: 'node.roof.glazingPanelEditor.grid',
            message:
              '{columns, plural, one {{columnCount} column} other {{columnCount} columns}} · {rows, plural, one {{rowCount} row} other {{rowCount} rows}}',
            values: { columns, rows, columnCount: String(columns), rowCount: String(rows) },
          },
        },
        ...(columns > 1
          ? [
              {
                key: 'panel.column',
                kind: 'number',
                label: /* i18n */ {
                  id: 'node.roof.glazingPanelEditor.column2',
                  message: 'Column',
                },
                min: 1,
                max: columns,
                step: 1,
              } as const,
            ]
          : []),
        ...(rows > 1
          ? [
              {
                key: 'panel.row',
                kind: 'number',
                label: /* i18n */ { id: 'node.roof.glazingPanelEditor.row2', message: 'Row' },
                min: 1,
                max: rows,
                step: 1,
              } as const,
            ]
          : []),
        {
          key: 'panel.infill',
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ {
            id: 'node.roof.glazingPanelEditor.panelInfill',
            message: 'Panel infill',
          },
          options: [DEFAULT, 'glass', 'solid', 'empty'],
          optionLabels: {
            [DEFAULT]: /* i18n */ {
              id: 'node.roof.glazingPanelEditor.default',
              message: 'Default',
            },
            ...INFILL,
          },
        },
      ],
    },
  ]
}

export function glazingGroups(node: RoofSegmentNode, context: Context): ParamGroup<ParamValues>[] {
  if (!isGlazedRoofSegment(node)) return []
  const glazing = getRoofGlazing(node)
  const barrel = node.roofType === 'barrel'
  return [
    {
      label: barrel ? 'Grid along the length' : 'Grid across the roof',
      fields: gridFields(
        'across',
        glazing.across,
        barrel
          ? /* i18n */ {
              id: 'node.roof.glazingPanel.dividesTheLengthOfEachArch',
              message: 'Divides the length of each arch bay into columns.',
            }
          : /* i18n */ {
              id: 'node.roof.glazingPanel.dividesEachRoofFaceIntoColumns',
              message: 'Divides each roof face into columns.',
            },
      ),
    },
    {
      label: barrel ? 'Grid within each arch bay' : 'Grid along the slope',
      fields: gridFields(
        'along',
        glazing.along,
        barrel
          ? /* i18n */ {
              id: 'node.roof.glazingPanel.subdividesEachFlatArchBayArch',
              message:
                'Subdivides each flat arch bay. Arch bays controls the divisions around the curve.',
            }
          : /* i18n */ {
              id: 'node.roof.glazingPanel.spacingIsMeasuredOnTheSlope',
              message: 'Spacing is measured on the slope, not its horizontal projection.',
            },
      ),
    },
    {
      label: 'Framing',
      fields: [
        measure(
          'frameWidth',
          /* i18n */ { id: 'node.roof.glazingPanel.frameWidth', message: 'Frame width' },
          context,
        ),
        measure(
          'frameDepth',
          /* i18n */ { id: 'node.roof.glazingPanel.frameDepth', message: 'Frame depth' },
          context,
        ),
        {
          key: `${PREFIX}frameColor`,
          kind: 'color',
          label: /* i18n */ { id: 'node.roof.glazingPanel.frameColor', message: 'Frame color' },
        },
      ],
    },
    {
      label: 'Glass',
      fields: [
        measure(
          'glassThickness',
          /* i18n */ { id: 'node.roof.glazingPanel.paneThickness', message: 'Pane thickness' },
          context,
        ),
        {
          key: `${PREFIX}glassColor`,
          kind: 'color',
          label: /* i18n */ { id: 'node.roof.glazingPanel.glassTint', message: 'Glass tint' },
        },
        percent(
          'glassOpacity',
          /* i18n */ { id: 'node.roof.glazingPanel.opacity', message: 'Opacity' },
          5,
        ),
        percent(
          'glassRoughness',
          /* i18n */ { id: 'node.roof.glazingPanel.roughness', message: 'Roughness' },
          0,
        ),
      ],
    },
    {
      label: 'Infill',
      fields: [
        {
          key: `${PREFIX}panelType`,
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ {
            id: 'node.roof.glazingPanel.defaultPanelInfill',
            message: 'Default panel infill',
          },
          options: ['glass', 'solid', 'empty'],
          optionLabels: INFILL,
        },
        {
          key: `${PREFIX}glazedEnds`,
          kind: 'boolean',
          label: /* i18n */ {
            id: 'node.roof.glazingPanel.closeTheRoofEnds',
            message: 'Close the roof ends',
          },
          hint: /* i18n */ {
            id: 'node.roof.glazingPanel.endInfillFillsTheSpaceAbove',
            message:
              'End infill fills the space above the walls. Edit room walls and ceilings separately.',
          },
        },
      ],
    },
    ...panelGroup(node, context),
  ]
}

const isMeasure = (field: string): field is Measure =>
  ['frameWidth', 'frameDepth', 'glassThickness'].includes(field)
const isPercent = (field: string) => ['glassOpacity', 'glassRoughness'].includes(field)

/** What a glazing field shows; undefined for a key that is not one. */
export function glazingFieldValue(node: RoofSegmentNode, key: string, context: Context): unknown {
  if (key === 'roofSystem') return isGlazedRoofSegment(node) ? 'glazed' : 'standard'
  if (key.startsWith('panel.')) {
    const shown = shownPanel(node, context.view)
    if (!shown) return undefined
    if (key === 'panel.face') return shown.face
    if (key === 'panel.column') return shown.column + 1
    if (key === 'panel.row') return shown.row + 1
    return getRoofGlazing(node).panels.some(isShown(shown))
      ? getGlazedRoofPanelType(node, shown.face, shown.column, shown.row)
      : DEFAULT
  }
  if (!key.startsWith(PREFIX)) return undefined
  const glazing = getRoofGlazing(node)
  const [field, sub] = key.slice(PREFIX.length).split('.') as [string, string | undefined]
  if (field === 'across' || field === 'along') return glazing[field][sub as keyof CurtainGrid]
  const value = (glazing as Record<string, unknown>)[field]
  if (isMeasure(field)) return metric(context) ? (value as number) * 1000 : value
  return isPercent(field) ? (value as number) * 100 : value
}

/** Which panel the rows go to; null for an edit that is not a pick. */
export function glazingPanelView(patch: ParamValues): Record<string, unknown> | null {
  // Another face has another grid: its first panel.
  if ('panel.face' in patch) return { panelFace: patch['panel.face'], panelColumn: 0, panelRow: 0 }
  if ('panel.column' in patch) return { panelColumn: Math.round(Number(patch['panel.column'])) - 1 }
  if ('panel.row' in patch) return { panelRow: Math.round(Number(patch['panel.row'])) - 1 }
  return null
}

/** The stored glazing an edit writes; null for a key that is not a glazing field. */
export function glazingPatch(
  node: RoofSegmentNode,
  patch: ParamValues,
  context: Context,
): Partial<RoofSegmentNode> | null {
  if ('roofSystem' in patch)
    return patch.roofSystem === 'standard' || supportsRoofGlazing(node)
      ? { roofSystem: patch.roofSystem as RoofSegmentNode['roofSystem'] }
      : null
  const glazing = getRoofGlazing(node)
  if ('panel.infill' in patch) {
    const shown = shownPanel(node, context.view)
    if (!shown) return null
    const { face, column, row } = shown
    const type = patch['panel.infill'] as PanelType | typeof DEFAULT
    const others = glazing.panels.filter((panel) => !isShown(shown)(panel))
    const panels = type === DEFAULT ? others : [...others, { face, column, row, type }]
    return { glazing: { ...glazing, panels } }
  }
  const key = Object.keys(patch).find((entry) => entry.startsWith(PREFIX))
  if (!key) return null
  const value = patch[key]
  const [field, sub] = key.slice(PREFIX.length).split('.') as [string, string | undefined]
  if (field === 'across' || field === 'along') {
    const next = sub === 'count' ? Math.round(Number(value)) : value
    return { glazing: { ...glazing, [field]: { ...glazing[field], [sub!]: next } } }
  }
  const stored = isMeasure(field)
    ? Math.max(0.001, metric(context) ? Number(value) / 1000 : Number(value))
    : isPercent(field)
      ? Number(value) / 100
      : value
  return { glazing: { ...glazing, [field]: stored } }
}
