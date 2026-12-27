import {
  type MessageDescriptor,
  type ParametricTargetContext,
  type ParamField,
  type ParamText,
  type ParamValues,
  resolveStairStringerLayout,
  resolveStairStructure,
  STAIR_STRINGER_SPACINGS_IN,
  StairConstruction,
  type StairNode,
  type StairSegmentNode,
  StairStructure,
  type StairStructureType,
  type StairTreadStock,
} from '@pascal-app/core'
import { lengthText } from '../shared/inspector-copy'

// How a stair's body and structure are built, as inspector fields: `construction.<field>` on a
// stair or on one of its flights, `structure.<field>` on the stair.

type Fields = ParamField<ParamValues>[]
type Context = Pick<ParametricTargetContext, 'display'>
const CONSTRUCTION = 'construction.'
const STRUCTURE = 'structure.'
const ORIGINAL = 'original'
const NONE = 'none'
const AUTO = 'auto'
const IN = 0.0254
/** The concrete a poured flight is painted when it carries no paint of its own. */
const CONCRETE_PRESET = 'library:concrete-raw'

const measure = (
  key: string,
  label: ParamText,
  min: number,
  step: number,
  max?: number,
): ParamField<ParamValues> => ({
  key,
  kind: 'number',
  label,
  unit: 'm',
  min,
  step,
  precision: 3,
  ...(max !== undefined && { max }),
})

// ─── Body ────────────────────────────────────────────────────────────

const BODY_LABELS: Record<StairConstruction['mode'], MessageDescriptor> = {
  solid: /* i18n */ { id: 'node.stair.constructionControls.solid', message: 'Solid' },
  waist: /* i18n */ { id: 'node.stair.constructionControls.waist', message: 'Waist' },
  open: /* i18n */ { id: 'node.stair.constructionControls.open', message: 'Open' },
  'side-stringers': /* i18n */ {
    id: 'node.stair.constructionControls.sideStringers',
    message: 'Side stringers',
  },
  'center-stringer': /* i18n */ {
    id: 'node.stair.constructionControls.centerStringer',
    message: 'Center stringer',
  },
}

type BodyOwner = Pick<StairNode | StairSegmentNode, 'construction'>

/** The body's rows. A flight without one of its own shows its stair's, which an edit starts from. */
export function constructionFields(
  node: BodyOwner,
  { inherited, structured }: { inherited?: StairConstruction; structured: boolean },
): Fields {
  const body = node.construction ?? inherited
  const framed = body && body.mode !== 'solid' && body.mode !== 'waist'
  const stringers = body?.mode === 'side-stringers' || body?.mode === 'center-stringer'
  return [
    {
      key: `${CONSTRUCTION}mode`,
      kind: 'enum',
      label: /* i18n */ { id: 'node.stair.constructionControls.body', message: 'Body' },
      options: [ORIGINAL, ...Object.keys(BODY_LABELS)],
      optionLabels: {
        ...BODY_LABELS,
        [ORIGINAL]: inherited
          ? /* i18n */ { id: 'node.stair.constructionControls.inherit', message: 'Inherit' }
          : structured
            ? /* i18n */ {
                id: 'node.stair.constructionControls.fromStructure',
                message: 'From structure',
              }
            : /* i18n */ { id: 'node.stair.constructionControls.original', message: 'Original' },
      },
    },
    ...(body?.mode === 'waist'
      ? [
          measure(
            `${CONSTRUCTION}waistThickness`,
            /* i18n */ {
              id: 'node.stair.constructionControls.waistThickness',
              message: 'Waist thickness',
            },
            0.001,
            0.01,
          ),
        ]
      : []),
    ...(body
      ? [
          measure(
            `${CONSTRUCTION}treadThickness`,
            /* i18n */ {
              id: 'node.stair.constructionControls.treadThickness',
              message: 'Tread thickness',
            },
            0.001,
            0.01,
          ),
          measure(
            `${CONSTRUCTION}nosing`,
            /* i18n */ { id: 'node.stair.constructionControls.nosing', message: 'Nosing' },
            0,
            0.005,
          ),
          measure(
            `${CONSTRUCTION}finishThickness`,
            /* i18n */ {
              id: 'node.stair.constructionControls.treadFinish',
              message: 'Tread finish',
            },
            0,
            0.005,
          ),
        ]
      : []),
    ...(framed
      ? [
          {
            key: `${CONSTRUCTION}closedRisers`,
            kind: 'boolean',
            label: /* i18n */ {
              id: 'node.stair.constructionControls.closedRisers',
              message: 'Closed risers',
            },
          } as const,
          ...(body.closedRisers
            ? [
                measure(
                  `${CONSTRUCTION}riserThickness`,
                  /* i18n */ {
                    id: 'node.stair.constructionControls.riserThickness',
                    message: 'Riser thickness',
                  },
                  0.001,
                  0.005,
                ),
              ]
            : []),
        ]
      : []),
    ...(stringers
      ? [
          measure(
            `${CONSTRUCTION}stringerWidth`,
            /* i18n */ {
              id: 'node.stair.constructionControls.stringerWidth',
              message: 'Stringer width',
            },
            0.001,
            0.01,
          ),
          measure(
            `${CONSTRUCTION}stringerDepth`,
            /* i18n */ {
              id: 'node.stair.constructionControls.stringerDepth',
              message: 'Stringer depth',
            },
            0.001,
            0.01,
          ),
        ]
      : []),
  ]
}

/** What a body row shows; undefined for a key that is not one. */
export function constructionValue(
  node: BodyOwner,
  key: string,
  inherited?: StairConstruction,
): unknown {
  if (!key.startsWith(CONSTRUCTION)) return undefined
  const field = key.slice(CONSTRUCTION.length) as keyof StairConstruction
  if (field === 'mode') return node.construction?.mode ?? ORIGINAL
  return (node.construction ?? inherited)?.[field]
}

/** The body an edit writes; null for a key that is not a body row. */
export function constructionPatch(
  node: BodyOwner,
  patch: ParamValues,
  inherited?: StairConstruction,
): { construction: StairConstruction | undefined } | null {
  const [key] = Object.keys(patch)
  if (!key?.startsWith(CONSTRUCTION)) return null
  if (patch[key] === ORIGINAL) return { construction: undefined }
  return {
    construction: StairConstruction.parse({
      ...(node.construction ?? inherited),
      [key.slice(CONSTRUCTION.length)]: patch[key],
    }),
  }
}

// ─── Structure ───────────────────────────────────────────────────────

const STRUCTURE_LABELS: Record<StairStructureType | typeof NONE, MessageDescriptor> = {
  [NONE]: /* i18n */ { id: 'node.stair.structureControls.originalBody', message: 'Original body' },
  'wood-stringers': /* i18n */ {
    id: 'node.stair.structureControls.woodStringers',
    message: 'Wood stringers',
  },
  concrete: /* i18n */ { id: 'node.stair.structureControls.concrete', message: 'Concrete' },
  'steel-stringers': /* i18n */ {
    id: 'node.stair.structureControls.steelStringers',
    message: 'Steel stringers',
  },
}

/** The lumber a tread is cut from; the trade size is a value, not copy. */
const TREAD_LABELS: Record<StairTreadStock, MessageDescriptor> = {
  '2x6-pair': /* i18n */ {
    id: 'node.stair.structureControls.twoStock',
    message: 'Two {stock}',
    values: { stock: '2x6' },
  },
  '5/4x6-pair': /* i18n */ {
    id: 'node.stair.structureControls.twoStock',
    message: 'Two {stock}',
    values: { stock: '5/4x6' },
  },
  '2x12': /* i18n */ {
    id: 'node.stair.structureControls.oneStock',
    message: 'One {stock}',
    values: { stock: '2x12' },
  },
  'plywood-finish': /* i18n */ {
    id: 'node.stair.structureControls.plywoodFinish',
    message: 'Plywood + finish',
  },
}

const stored = (node: StairNode) => {
  const parsed = node.structure ? StairStructure.safeParse(node.structure) : null
  return parsed?.success ? parsed.data : null
}

/** A flight's stringers in one line: `3 stringers at 1' 4" o.c. (auto)`. */
function stringersText(
  layout: ReturnType<typeof resolveStairStringerLayout>,
  context: Context,
): ParamText {
  const values = {
    count: layout.count,
    spacing: lengthText(layout.spacing, context),
  }
  const line: ParamText = layout.steel
    ? layout.count > 1
      ? /* i18n */ {
          id: 'node.stair.structureControls.countSteelChannelsAtSpacing',
          message:
            '{count, plural, one {# steel channel at {spacing} o.c.} other {# steel channels at {spacing} o.c.}}',
          values,
        }
      : /* i18n */ {
          id: 'node.stair.structureControls.countSteelChannels',
          message: '{count, plural, one {# steel channel} other {# steel channels}}',
          values,
        }
    : layout.count > 1
      ? /* i18n */ {
          id: 'node.stair.structureControls.countStringersAtSpacing',
          message:
            '{count, plural, one {# stringer at {spacing} o.c.} other {# stringers at {spacing} o.c.}}',
          values,
        }
      : /* i18n */ {
          id: 'node.stair.structureControls.countStringers',
          message: '{count, plural, one {# stringer} other {# stringers}}',
          values,
        }
  if (!layout.auto) return line
  return /* i18n */ {
    id: 'node.stair.structureControls.layoutAuto',
    message: '{layout} (auto)',
    comment: 'The stringer count was chosen automatically, not set by hand.',
    values: { layout: line },
  }
}

const plain = (key: string, options: readonly string[], label: ParamText) =>
  ({
    key,
    kind: 'enum',
    label,
    options,
    optionLabels: Object.fromEntries(
      options.map((option) => [
        option,
        /* i18n */ {
          id: 'node.stair.structureControls.stock',
          message: '{stock}',
          values: { stock: option },
        },
      ]),
    ),
  }) satisfies ParamField<ParamValues>

/** The structure's rows, with the stringers each flight lands on listed under them. */
export function structureFields(
  node: StairNode,
  flights: readonly StairSegmentNode[],
  context: Context,
): Fields {
  const resolved = resolveStairStructure(node)
  const structure = stored(node)
  const type: ParamField<ParamValues> = {
    key: `${STRUCTURE}type`,
    kind: 'enum',
    label: /* i18n */ { id: 'node.stair.structureControls.structure', message: 'Structure' },
    options: Object.keys(STRUCTURE_LABELS),
    optionLabels: STRUCTURE_LABELS,
  }
  if (!resolved || !structure) return [type]
  const wood = resolved.type === 'wood-stringers'
  const widths = flights.length ? flights.map((flight) => flight.width) : [node.width]
  const layouts =
    resolved.type === 'concrete'
      ? []
      : widths.map((width) => resolveStairStringerLayout(width, resolved))
  const autoCount = layouts.length
    ? resolveStairStringerLayout(widths[0]!, { ...resolved, stringerCount: undefined }).count
    : 0
  const spacing = String(spacingOf(structure))
  const spacings = [...new Set([...STAIR_STRINGER_SPACINGS_IN.map(String), spacing])].sort(
    (a, b) => Number(a) - Number(b),
  )
  return [
    type,
    ...(wood
      ? [
          plain(
            `${STRUCTURE}stringerStock`,
            ['2x12', '2x10'],
            /* i18n */ { id: 'node.stair.structureControls.stringers', message: 'Stringers' },
          ),
          {
            key: `${STRUCTURE}stringerType`,
            kind: 'enum',
            label: /* i18n */ {
              id: 'node.stair.structureControls.stringerType',
              message: 'Stringer type',
            },
            options: ['cut', 'housed'],
            optionLabels: {
              cut: /* i18n */ { id: 'node.stair.structureControls.cut', message: 'Cut' },
              housed: /* i18n */ {
                id: 'node.stair.structureControls.housedSides',
                message: 'Housed sides',
              },
            },
          } as const,
          {
            key: `${STRUCTURE}stringerSpacing`,
            kind: 'enum',
            label: /* i18n */ {
              id: 'node.stair.structureControls.maxSpacing',
              message: 'Max spacing',
            },
            options: spacings,
            optionLabels: Object.fromEntries(
              spacings.map((inches) => [
                inches,
                /* i18n */ {
                  id: 'node.stair.structureControls.inchesInOC',
                  message: '{inches} in o.c.',
                  values: { inches: Number(inches) },
                },
              ]),
            ),
          } as const,
        ]
      : []),
    ...(layouts.length
      ? [
          {
            key: `${STRUCTURE}stringerCount`,
            kind: 'enum',
            label: /* i18n */ {
              id: 'node.stair.structureControls.stringerCount',
              message: 'Stringer count',
            },
            options: [AUTO, '2', '3', '4', '5', '6', '7', '8'],
            optionLabels: {
              [AUTO]: /* i18n */ {
                id: 'node.stair.structureControls.autoAutocount',
                message: 'Auto ({autoCount})',
                values: { autoCount },
              },
            },
          } as const,
          {
            key: `${STRUCTURE}treadStock`,
            kind: 'enum',
            label: /* i18n */ { id: 'node.stair.structureControls.treads', message: 'Treads' },
            options: [AUTO, ...Object.keys(TREAD_LABELS)],
            optionLabels: {
              ...TREAD_LABELS,
              [AUTO]: /* i18n */ {
                id: 'node.stair.structureControls.autoTreads',
                message: 'Auto ({treads})',
                values: { treads: TREAD_LABELS[resolved.treadStock] },
              },
            },
          } as const,
          {
            key: `${STRUCTURE}closedRisers`,
            kind: 'enum',
            label: /* i18n */ { id: 'node.stair.structureControls.risers', message: 'Risers' },
            options: [AUTO, 'yes', 'no'],
            optionLabels: {
              [AUTO]: resolved.closedRisers
                ? /* i18n */ {
                    id: 'node.stair.structureControls.autoClosed',
                    message: 'Auto (closed)',
                  }
                : /* i18n */ {
                    id: 'node.stair.structureControls.autoOpen',
                    message: 'Auto (open)',
                  },
              yes: /* i18n */ {
                id: 'node.stair.structureControls.closed1x8Boards',
                message: 'Closed (1x8 boards)',
              },
              no: /* i18n */ { id: 'node.stair.structureControls.open', message: 'Open' },
            },
          } as const,
        ]
      : []),
    ...(wood
      ? [
          {
            key: `${STRUCTURE}treated`,
            kind: 'enum',
            label: /* i18n */ { id: 'node.stair.structureControls.lumber', message: 'Lumber' },
            options: [AUTO, 'yes', 'no'],
            optionLabels: {
              [AUTO]: resolved.treated
                ? /* i18n */ {
                    id: 'node.stair.structureControls.autoPressureTreated',
                    message: 'Auto (pressure-treated)',
                  }
                : /* i18n */ {
                    id: 'node.stair.structureControls.autoUntreated',
                    message: 'Auto (untreated)',
                  },
              yes: /* i18n */ {
                id: 'node.stair.structureControls.pressureTreated',
                message: 'Pressure-treated',
              },
              no: /* i18n */ {
                id: 'node.stair.structureControls.untreated',
                message: 'Untreated',
              },
            },
          } as const,
        ]
      : []),
    {
      ...measure(
        `${STRUCTURE}nosing`,
        /* i18n */ { id: 'node.stair.structureControls.nosing', message: 'Nosing' },
        0,
        0.005,
        0.1,
      ),
      ...(resolved.type === 'concrete' && {
        hint: /* i18n */ {
          id: 'node.stair.structureControls.aSolidPouredFlightOnA',
          message: 'A solid poured flight on a footing; risers closed, no stringers.',
        },
      }),
    },
    ...(layouts.length
      ? [
          {
            key: 'stringers',
            kind: 'list',
            items: layouts.map((layout, index) => ({
              key: `stringers/${index}`,
              label:
                layouts.length > 1
                  ? /* i18n */ {
                      id: 'node.stair.structureControls.flightLayout',
                      message: 'Flight {number}: {layout}',
                      values: { number: index + 1, layout: stringersText(layout, context) },
                    }
                  : stringersText(layout, context),
            })),
          } as const,
        ]
      : []),
  ]
}

const spacingOf = (structure: StairStructure) =>
  Math.round((structure.stringerSpacing / IN) * 100) / 100

/** What a structure row shows; undefined for a key that is not one. */
export function structureValue(node: StairNode, key: string): unknown {
  if (!key.startsWith(STRUCTURE)) return undefined
  const structure = stored(node)
  const field = key.slice(STRUCTURE.length) as keyof StairStructure
  if (field === 'type') return structure?.type ?? NONE
  if (!structure) return undefined
  switch (field) {
    case 'stringerSpacing':
      return String(spacingOf(structure))
    case 'nosing':
      return resolveStairStructure(node)?.nosing
    case 'closedRisers':
    case 'treated':
      return structure[field] === undefined ? AUTO : structure[field] ? 'yes' : 'no'
    default:
      return structure[field] === undefined ? AUTO : String(structure[field])
  }
}

/** The structure an edit writes, and the concrete a poured flight wears until it is painted. */
export function structurePatch(node: StairNode, patch: ParamValues): Partial<StairNode> | null {
  const [key] = Object.keys(patch)
  if (!key?.startsWith(STRUCTURE)) return null
  const field = key.slice(STRUCTURE.length)
  const value = patch[key]
  const structure = stored(node)
  if (field === 'type') {
    const poured = node.materialPreset === CONCRETE_PRESET
    if (value === NONE)
      return { structure: undefined, ...(poured && { materialPreset: undefined }) }
    const painted = node.material !== undefined || typeof node.materialPreset === 'string'
    return {
      structure: StairStructure.parse({ ...structure, type: value }),
      ...(value === 'concrete' && !painted && { materialPreset: CONCRETE_PRESET }),
      ...(value !== 'concrete' && poured && { materialPreset: undefined }),
    }
  }
  const set =
    value === AUTO
      ? undefined
      : field === 'stringerSpacing'
        ? Number(value) * IN
        : field === 'stringerCount'
          ? Number(value)
          : field === 'closedRisers' || field === 'treated'
            ? value === 'yes'
            : value
  return { structure: StairStructure.parse({ ...structure, [field]: set }) }
}
