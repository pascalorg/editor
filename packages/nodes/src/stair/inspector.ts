import {
  type AnyNode,
  type AnyNodeId,
  getBoundarySurfaces,
  isNativeSlab,
  type MessageDescriptor,
  measureStair,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  planStairPreset,
  planStairRiseEdit,
  planStairSizingEdit,
  resolveStairArcDimensions,
  resolveStairTotalRise,
  type SlabNode,
  type StairLayoutPreset,
  type StairNode,
  type StairPresetOptions,
  type StairSegmentNode,
  type StairType,
} from '@pascal-app/core'
import {
  getStairLevelOptions,
  resolveStairDestinationLevel,
  resolveStairFromLevelId,
  resolveStairToLevelId,
  turnActions,
} from '@pascal-app/editor'
import { createElement } from 'react'
import { childListField } from '../shared/child-list'
import { lengthText, levelText, namedText, noticesField } from '../shared/inspector-copy'
import { planAddedFlight, planAddedLanding, stairSegments } from './add-segment'
import {
  constructionFields,
  constructionPatch,
  constructionValue,
  structureFields,
  structurePatch,
  structureValue,
} from './body-fields'
import { getStairDestinationUpdates } from './destination'
import { railingGroups, railingPatch, railingValue } from './railing-fields'
import { getStairTypeChange } from './stair-type'

type Nodes = Record<string, AnyNode>
type Context = ParametricTargetContext
type Fields = ParamField<ParamValues>[]
const LAYOUT = 'layout.'
const TARGET = 'targets.'

/** Slabs this high off the storey floor read as decks; lower ones are floors a stair starts on. */
const DECK_DESTINATION_MIN_ELEVATION = 0.5

/** Core's stair diagnostics in the UI language; codes without fixed text show core's message. */
const DIAGNOSTICS: Partial<Record<string, MessageDescriptor>> = {
  'invalid-rise': /* i18n */ {
    id: 'node.stair.diagnostic.invalidRise',
    message: 'The destination must be above the stair base.',
  },
  'landing-overlap': /* i18n */ {
    id: 'node.stair.diagnostic.landingOverlap',
    message:
      'Landing depth exceeds a full circle at the walking line; the visible landing is limited to one circle.',
  },
  'narrow-winder-end': /* i18n */ {
    id: 'node.stair.diagnostic.narrowWinderEnd',
    message: 'The narrow end of a winder tread is below 0.10 m; check the intended stair use.',
  },
  'invalid-flight': /* i18n */ {
    id: 'node.stair.diagnostic.invalidFlight',
    message: 'Flight dimensions and integer riser count must be positive.',
  },
  'riser-target': /* i18n */ {
    id: 'node.stair.diagnostic.riserTarget',
    message: 'Riser height exceeds the design target.',
  },
  'going-target': /* i18n */ {
    id: 'node.stair.diagnostic.goingTarget',
    message: 'Going is below the design target.',
  },
  'comfort-target': /* i18n */ {
    id: 'node.stair.diagnostic.comfortTarget',
    message: 'Two risers plus going is outside the 0.60–0.65 m design range.',
  },
  'nonuniform-risers': /* i18n */ {
    id: 'node.stair.diagnostic.nonuniformRisers',
    message:
      'Flight riser heights differ. Use uniform-riser repair only if this is a proposed design.',
  },
  'raised-landing': /* i18n */ {
    id: 'node.stair.diagnostic.raisedLanding',
    message: 'A landing has a stored rise; inspect its transition before repair.',
  },
  'arrival-mismatch': /* i18n */ {
    id: 'node.stair.diagnostic.arrivalMismatch',
    message: 'The flight chain does not reach the declared destination.',
  },
  'headroom-unresolved': /* i18n */ {
    id: 'node.stair.diagnostic.headroomUnresolved',
    message:
      'Detailed headroom could not be evaluated: check riser counts and the surface query budget.',
  },
  'headroom-target': /* i18n */ {
    id: 'node.stair.diagnostic.headroomTarget',
    message: 'Overhead surfaces leave less than the target headroom.',
  },
}

const TYPES: Record<StairType, MessageDescriptor> = {
  straight: /* i18n */ { id: 'node.stair.panel.straight', message: 'Straight' },
  curved: /* i18n */ { id: 'node.stair.panel.curved', message: 'Curved' },
  spiral: /* i18n */ { id: 'node.stair.panel.spiral', message: 'Spiral' },
}

/** What a scene says of one stair, worked out once for all the rows that show it. */
const perScene = new WeakMap<Nodes, Map<string, unknown>>()
function once<T>(nodes: Nodes, key: string, compute: () => T): T {
  const known = perScene.get(nodes) ?? new Map<string, unknown>()
  perScene.set(nodes, known)
  if (!known.has(key)) known.set(key, compute())
  return known.get(key) as T
}
const measured = (node: StairNode, nodes: Nodes) =>
  nodes[node.id] === node
    ? once(nodes, `measure:${node.id}`, () => measureStair(node, nodes))
    : measureStair(node, nodes)

/** The plan an edit makes, or why it cannot be made. */
function attempt<T>(plan: () => T): { plan: T } | { refused: string } {
  try {
    return { plan: plan() }
  } catch (error) {
    if (!(error instanceof RangeError)) throw error
    return { refused: error.message }
  }
}

const length = (
  key: string,
  label: ParamText,
  more: Partial<Extract<ParamField<ParamValues>, { kind: 'number' }>> = {},
): ParamField<ParamValues> => ({
  key,
  kind: 'number',
  label,
  unit: 'm',
  min: 0.001,
  step: 0.05,
  precision: 2,
  ...more,
})

// ─── Layout ──────────────────────────────────────────────────────────

type LayoutChoice = Required<
  Pick<
    StairPresetOptions,
    'turn' | 'turningStrategy' | 'innerGap' | 'walkingLineOffset' | 'division'
  >
>

/** How the layout tiles turn: as the rows say, else as the stair already does. */
function layoutChoice(segments: readonly StairSegmentNode[], view: Context['view']): LayoutChoice {
  const winder = segments.find((segment) => segment.winder)?.winder
  const turned = segments
    .slice(1)
    .filter((segment) => segment.attachmentSide !== 'front')
    .at(-1)
  return {
    turn: winder?.turn ?? (turned?.attachmentSide as 'left' | 'right' | undefined) ?? 'left',
    turningStrategy: winder ? 'winder' : 'landing',
    innerGap: winder?.innerGap ?? 0,
    walkingLineOffset: winder?.walkingLineOffset ?? 0.5,
    division: winder?.division ?? 'equal-going',
    ...(view?.layout as Partial<LayoutChoice> | undefined),
  }
}

const planLayout = (
  node: StairNode,
  nodes: Nodes,
  layout: StairLayoutPreset,
  choice: LayoutChoice,
) => attempt(() => planStairPreset(node, nodes, { layout, ...choice }))

const shapeOf = (segment: StairSegmentNode) =>
  JSON.stringify([
    segment.segmentType,
    segment.attachmentSide,
    segment.stepCount,
    segment.width.toFixed(4),
    segment.length.toFixed(4),
    segment.height.toFixed(4),
    segment.winder ?? null,
  ])

const LAYOUTS: Record<StairLayoutPreset, { label: MessageDescriptor; path: string }> = {
  straight: {
    label: /* i18n */ { id: 'node.stair.layout.straight', message: 'Straight' },
    path: 'M16 27V5',
  },
  l: {
    label: /* i18n */ {
      id: 'node.stair.layout.turn',
      message: '{layout} turn',
      values: { layout: 'L' },
    },
    path: 'M7 27V7H27',
  },
  u: {
    label: /* i18n */ {
      id: 'node.stair.layout.turn',
      message: '{layout} turn',
      values: { layout: 'U' },
    },
    path: 'M7 27V7H25V27',
  },
}

function layoutPlans(node: StairNode, nodes: Nodes, choice: LayoutChoice) {
  const plans = () =>
    Object.fromEntries(
      (Object.keys(LAYOUTS) as StairLayoutPreset[]).map((layout) => [
        layout,
        planLayout(node, nodes, layout, choice),
      ]),
    ) as Record<StairLayoutPreset, ReturnType<typeof planLayout>>
  return nodes[node.id] === node
    ? once(nodes, `layout:${node.id}:${JSON.stringify(choice)}`, plans)
    : plans()
}

/** The layout the stair stands in exactly; a tile always changes something, or it is this one. */
function standingLayout(node: StairNode, nodes: Nodes, choice: LayoutChoice) {
  const now = stairSegments(node, nodes).map(shapeOf).join()
  return (
    Object.entries(layoutPlans(node, nodes, choice)).find(
      ([, result]) => 'plan' in result && result.plan.segments.map(shapeOf).join() === now,
    )?.[0] ?? null
  )
}

function layoutGroup(node: StairNode, nodes: Nodes, context: Context): ParamGroup<ParamValues> {
  const choice = layoutChoice(stairSegments(node, nodes), context.view)
  const plans = layoutPlans(node, nodes, choice)
  const size = (meters: number) => lengthText(meters, context)
  const flipped = choice.turn === 'right'
  return {
    label: 'Layout',
    fields: [
      {
        key: `${LAYOUT}turn`,
        kind: 'enum',
        display: 'segmented',
        options: ['left', 'right'],
        optionLabels: {
          left: /* i18n */ { id: 'node.stair.panel.leftTurn', message: 'Left turn' },
          right: /* i18n */ { id: 'node.stair.panel.rightTurn', message: 'Right turn' },
        },
      },
      {
        key: `${LAYOUT}turningStrategy`,
        kind: 'enum',
        display: 'segmented',
        options: ['landing', 'winder'],
        optionLabels: {
          landing: /* i18n */ { id: 'node.stair.panel.landing', message: 'Landing' },
          winder: /* i18n */ { id: 'node.stair.panel.winder', message: 'Winder' },
        },
      },
      ...(choice.turningStrategy === 'winder'
        ? ([
            length(
              `${LAYOUT}innerGap`,
              /* i18n */ { id: 'node.stair.panel.innerGap', message: 'Inner gap' },
              { min: 0 },
            ),
            length(
              `${LAYOUT}walkingLineOffset`,
              /* i18n */ {
                id: 'node.stair.panel.walkingLineOffset',
                message: 'Walking line offset',
              },
            ),
            {
              key: `${LAYOUT}division`,
              kind: 'enum',
              display: 'segmented',
              options: ['equal-going', 'equal-angle'],
              optionLabels: {
                'equal-going': /* i18n */ {
                  id: 'node.stair.panel.equalGoing',
                  message: 'Equal going',
                },
                'equal-angle': /* i18n */ {
                  id: 'node.stair.panel.equalAngle',
                  message: 'Equal angle',
                },
              },
            },
          ] satisfies Fields)
        : []),
      {
        key: 'layout',
        kind: 'preset',
        presets: (Object.keys(LAYOUTS) as StairLayoutPreset[]).map((layout) => {
          const result = plans[layout]
          return {
            id: layout,
            label: LAYOUTS[layout].label,
            patch: { layout },
            thumbnail: () => layoutThumbnail(LAYOUTS[layout].path, flipped),
            ...('plan' in result
              ? {
                  detail: `${size(result.plan.footprint.width)} × ${size(result.plan.footprint.length)}`,
                }
              : { unavailable: result.refused }),
          }
        }),
      },
    ],
  }
}

const layoutThumbnail = (path: string, flipped: boolean) =>
  createElement(
    'svg',
    { 'aria-hidden': true, width: 20, height: 20, viewBox: '0 0 32 32', fill: 'none' },
    createElement('path', {
      d: path,
      stroke: 'currentColor',
      strokeWidth: 6,
      strokeLinecap: 'square',
      strokeLinejoin: 'miter',
      ...(flipped && { transform: 'translate(32 0) scale(-1 1)' }),
    }),
  )

// ─── Sizing ──────────────────────────────────────────────────────────

function sizingGroups(node: StairNode, nodes: Nodes, context: Context): ParamGroup<ParamValues>[] {
  const { flights, headroom, diagnostics } = measured(node, nodes)
  const size = (meters: number | null) => (meters === null ? '—' : lengthText(meters, context))
  // Two flights can fail the same check: it is said once.
  const notices = new Map<string, ParamText>()
  for (const { code, message } of diagnostics) {
    const label = DIAGNOSTICS[code] ?? message
    notices.set(typeof label === 'string' ? label : label.id!, label)
  }
  const sizing = attempt(() => planStairSizingEdit(node, nodes))
  if ('refused' in sizing) notices.set(sizing.refused, sizing.refused)
  return [
    ...(notices.size
      ? [
          {
            label: 'Sizing checks',
            fields: noticesField(
              'diagnostics',
              [...notices].map(([key, label]) => ({ key, label })),
            ),
          },
        ]
      : []),
    {
      label: 'Measurements',
      defaultExpanded: false,
      fields: [
        {
          key: 'measurements',
          kind: 'list',
          items: [
            ...flights.map((flight, index) => ({
              key: `measurements/${flight.nodeId}`,
              label: /* i18n */ {
                id: 'node.stair.panel.flightMeasurements',
                message:
                  'Flight {number}: {count, plural, one {{riserCount} riser} other {{riserCount} risers}} · R {riser} · T {going} · {slope}',
                values: {
                  number: index + 1,
                  count: flight.count,
                  riserCount: String(flight.count),
                  riser: size(flight.riserHeight),
                  going: size(flight.going),
                  slope:
                    flight.slope === null ? '—' : `${((flight.slope * 180) / Math.PI).toFixed(1)}°`,
                },
              },
            })),
            {
              key: 'measurements/headroom',
              label: /* i18n */ {
                id: 'node.stair.panel.headroomOf',
                message: 'Headroom: {headroom}',
                values: {
                  headroom:
                    headroom.status === 'unresolved'
                      ? /* i18n */ { id: 'node.stair.panel.notEvaluated', message: 'Not evaluated' }
                      : headroom.minimum === null
                        ? /* i18n */ {
                            id: 'node.stair.panel.noOverheadSurface',
                            message: 'No overhead surface',
                          }
                        : size(headroom.minimum),
                },
              },
              detail: /* i18n */ {
                id: 'node.stair.panel.floorsCeilingsAndStairsOnly',
                message: 'Floors, ceilings and stairs only.',
              },
            },
          ],
        },
      ],
    },
    {
      label: 'Design targets',
      defaultExpanded: false,
      fields: [
        length(
          `${TARGET}maxRiserHeight`,
          /* i18n */ { id: 'node.stair.panel.targetMaxRiser', message: 'Target max riser' },
          { step: 0.005, precision: 3 },
        ),
        length(
          `${TARGET}minimumGoing`,
          /* i18n */ {
            id: 'node.stair.panel.targetMinimumGoing',
            message: 'Target minimum going',
          },
          { step: 0.01, precision: 3 },
        ),
        length(
          `${TARGET}targetGoing`,
          /* i18n */ { id: 'node.stair.panel.targetGoing', message: 'Target going' },
          { step: 0.01, precision: 3 },
        ),
        length(
          `${TARGET}minimumHeadroom`,
          /* i18n */ { id: 'node.stair.panel.targetHeadroom', message: 'Target headroom' },
        ),
      ],
    },
  ]
}

// ─── Arrival, rise and opening ───────────────────────────────────────

/** The deck the stair lands on, when it does. */
function deckOf(node: StairNode, nodes: Nodes): SlabNode | undefined {
  const deck = node.deckSlabId ? nodes[node.deckSlabId] : undefined
  return isNativeSlab(deck) ? deck : undefined
}

function destinationDecks(node: StairNode, nodes: Nodes): SlabNode[] {
  const level = node.parentId ? nodes[node.parentId] : undefined
  if (level?.type !== 'level') return []
  return level.children
    .map((id) => nodes[id])
    .filter(
      (child): child is SlabNode =>
        isNativeSlab(child) &&
        (child.id === node.deckSlabId || child.elevation >= DECK_DESTINATION_MIN_ELEVATION),
    )
}

function surfaceGroup(node: StairNode, nodes: Nodes, { sceneApi }: Context) {
  if (node.stairType !== 'straight') return []
  const parent = node.parentId ? nodes[node.parentId] : undefined
  const levelId =
    node.destinationSurfaceId && node.parentId === node.destinationSurfaceId
      ? parent?.parentId
      : node.parentId
  const near = getBoundarySurfaces(nodes, levelId, sceneApi.installedPlugins?.())
  if (!near.length && !node.destinationSurfaceId) return []
  const connected = node.destinationSurfaceId ? nodes[node.destinationSurfaceId] : undefined
  const hint: ParamText =
    node.autoSurfaceSnap === false
      ? /* i18n */ {
          id: 'node.stair.panel.movingThisStairKeepsItsCurrent',
          message: 'Moving this stair keeps its current rise, steps, and run.',
        }
      : !connected
        ? /* i18n */ {
            id: 'node.stair.panel.dragNearADeckPatioConcrete',
            message: 'Drag near a deck, patio, concrete slab, or landing edge to fit the stair.',
          }
        : connected.name
          ? /* i18n */ {
              id: 'node.stair.panel.connectedTo',
              message: 'Connected to {surface}. Move the stair to connect to another edge.',
              values: { surface: connected.name },
            }
          : /* i18n */ {
              id: 'node.stair.panel.connectedToSurface',
              message: 'Connected to a surface. Move the stair to connect to another edge.',
            }
  return [
    {
      label: 'Surface connection',
      fields: [
        {
          key: 'autoSurfaceSnap',
          kind: 'boolean',
          label: /* i18n */ {
            id: 'node.stair.panel.snapToNearbySurfaces',
            message: 'Snap to nearby surfaces',
          },
          hint,
        },
      ],
    } satisfies ParamGroup<ParamValues>,
  ]
}

function arrivalGroups(node: StairNode, nodes: Nodes, context: Context): ParamGroup<ParamValues>[] {
  const levels = getStairLevelOptions(nodes, node)
  const decks = destinationDecks(node, nodes)
  const deck = deckOf(node, nodes)
  const levelNames = Object.fromEntries(
    levels.map((level) => [level.id, levelText(level, context)]),
  )
  const follows = node.totalRise == null
  const landings = stairSegments(node, nodes)
    .filter((segment) => segment.segmentType === 'landing')
    .reduce((sum, segment) => sum + segment.height, 0)
  return [
    {
      label: 'Arrival',
      fields: [
        {
          key: 'fromLevelId',
          kind: 'enum',
          label: /* i18n */ { id: 'node.stair.panel.from', message: 'From' },
          options: levels.map((level) => level.id),
          optionLabels: levelNames,
        },
        {
          key: 'destination',
          kind: 'enum',
          label: /* i18n */ { id: 'node.stair.panel.to', message: 'To' },
          options: [...levels, ...decks].map(({ id }) => id),
          optionLabels: {
            ...levelNames,
            ...Object.fromEntries(
              decks.map((entry) => [
                entry.id,
                entry.name
                  ? namedText(entry.name)
                  : /* i18n */ { id: 'node.stair.panel.deck', message: 'Deck' },
              ]),
            ),
          },
        },
        {
          key: 'riseMode',
          kind: 'enum',
          display: 'segmented',
          label: /* i18n */ { id: 'node.stair.panel.rise', message: 'Rise' },
          options: ['follows', 'custom'],
          optionLabels: {
            follows: deck
              ? /* i18n */ { id: 'node.stair.panel.followsDeck', message: 'Follows deck' }
              : /* i18n */ { id: 'node.stair.panel.followsLevel', message: 'Follows level' },
            custom: /* i18n */ { id: 'node.stair.panel.customRise', message: 'Custom rise' },
          },
          ...(follows && {
            hint: /* i18n */ {
              id: 'node.panel.currently',
              message: 'Currently {value}',
              values: {
                value: lengthText(resolveStairTotalRise(node, nodes), context),
              },
            },
          }),
        },
        ...(follows
          ? []
          : [
              length(
                'totalRise',
                /* i18n */ { id: 'node.stair.panel.rise', message: 'Rise' },
                { min: (node.stairType === 'straight' ? Math.max(0, landings) : 0) + 0.001 },
              ),
            ]),
        ...(node.stairType === 'spiral'
          ? [
              {
                key: 'topLandingMode',
                kind: 'enum',
                display: 'segmented',
                label: /* i18n */ { id: 'node.stair.panel.landing', message: 'Landing' },
                options: ['none', 'integrated'],
                optionLabels: {
                  none: /* i18n */ { id: 'node.stair.panel.none', message: 'None' },
                  integrated: /* i18n */ {
                    id: 'node.stair.panel.integrated',
                    message: 'Integrated',
                  },
                },
              } as const,
              ...(node.topLandingMode === 'integrated'
                ? [
                    length(
                      'topLandingDepth',
                      /* i18n */ { id: 'node.stair.panel.topLanding', message: 'Top Landing' },
                      {
                        max:
                          Math.PI *
                          2 *
                          resolveStairArcDimensions(node, resolveStairTotalRise(node, nodes))
                            .walkingRadius,
                      },
                    ),
                  ]
                : []),
            ]
          : []),
      ],
    },
    // A stair to a deck lands on it, not through it.
    ...(deck
      ? []
      : [
          {
            label: 'Opening',
            fields: [
              {
                key: 'slabOpeningMode',
                kind: 'enum',
                display: 'segmented',
                label: /* i18n */ {
                  id: 'node.stair.panel.openingAbove',
                  message: 'Opening in the floor above',
                },
                options: ['none', 'destination'],
                optionLabels: {
                  none: /* i18n */ { id: 'node.stair.panel.none', message: 'None' },
                  destination: /* i18n */ {
                    id: 'node.stair.panel.openingAuto',
                    message: 'Automatic',
                  },
                },
              },
              ...(node.slabOpeningMode === 'destination'
                ? [
                    length(
                      'openingOffset',
                      /* i18n */ {
                        id: 'node.stair.panel.openingOffset',
                        message: 'Opening Offset',
                      },
                      { min: 0, step: 0.01 },
                    ),
                  ]
                : []),
            ],
          } satisfies ParamGroup<ParamValues>,
        ]),
  ]
}

// ─── Segments and shape ──────────────────────────────────────────────

function segmentKind({ segmentType }: StairSegmentNode): ParamText {
  return /* i18n */ {
    id: 'node.stair.panel.segmentType',
    message: '{type, select, landing {Landing} other {Stair}}',
    values: { type: segmentType },
  }
}

function segmentsGroup(node: StairNode, nodes: Nodes, context: Context): ParamGroup<ParamValues> {
  const { sceneApi } = context
  const live = () => {
    const stair = sceneApi.get<StairNode>(node.id as AnyNodeId)
    return stair?.type === 'stair' ? stair : null
  }
  const add = (plan: typeof planAddedFlight | typeof planAddedLanding) => () => {
    const stair = live()
    if (stair) sceneApi.applyChanges!(plan(stair, sceneApi.nodes() as Nodes).changes)
  }
  return {
    label: 'Segments',
    fields: [
      childListField('children', node, stairSegments(node, nodes), context, {
        detail: segmentKind,
        add: [
          {
            label: /* i18n */ { id: 'node.stair.panel.addFlight', message: 'Add flight' },
            onClick: add(planAddedFlight),
          },
          {
            label: /* i18n */ { id: 'node.stair.panel.addLanding', message: 'Add landing' },
            onClick: add(planAddedLanding),
          },
        ],
      }),
    ],
  }
}

function geometryGroup(node: StairNode): ParamGroup<ParamValues> {
  const spiral = node.stairType === 'spiral'
  return {
    label: 'Geometry',
    fields: [
      length('width', /* i18n */ { id: 'node.stair.panel.width', message: 'Width' }),
      {
        key: 'stepCount',
        kind: 'number',
        label: /* i18n */ { id: 'node.stair.panel.steps', message: 'Steps' },
        min: 2,
        step: 1,
      },
      ...(spiral
        ? []
        : [
            {
              key: 'fillToFloor',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.stair.panel.fitToFloor', message: 'Fit To Floor' },
            } as const,
          ]),
      ...(spiral || !(node.fillToFloor ?? true)
        ? [
            length(
              'thickness',
              /* i18n */ { id: 'node.stair.panel.thickness', message: 'Thickness' },
              { step: 0.01 },
            ),
          ]
        : []),
      length(
        'innerRadius',
        /* i18n */ { id: 'node.stair.panel.innerRadius', message: 'Inner Radius' },
      ),
      {
        key: 'sweepDirection',
        kind: 'enum',
        display: 'segmented',
        options: ['positive', 'negative'],
        optionLabels: {
          positive: /* i18n */ { id: 'node.stair.panel.clockwise', message: 'Clockwise' },
          negative: /* i18n */ {
            id: 'node.stair.panel.counterclockwise',
            message: 'Counterclockwise',
          },
        },
      },
      {
        key: 'sweep',
        kind: 'number',
        label: /* i18n */ { id: 'node.stair.panel.sweep', message: 'Sweep' },
        unit: 'rad',
        min: Math.PI / 18000,
        step: Math.PI / 180,
      },
      ...(spiral
        ? ([
            {
              key: 'showCenterColumn',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.stair.panel.centerColumn', message: 'Center Column' },
            },
            {
              key: 'showStepSupports',
              kind: 'boolean',
              label: /* i18n */ { id: 'node.stair.panel.stepSupports', message: 'Step Supports' },
            },
          ] as const)
        : []),
    ],
  }
}

function stairGroups(node: StairNode, context: Context): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes() as Nodes
  const straight = (node.stairType ?? 'straight') === 'straight'
  const flights = stairSegments(node, nodes).filter((segment) => segment.segmentType === 'stair')
  return [
    {
      label: 'Type',
      fields: [
        {
          key: 'stairType',
          kind: 'enum',
          display: 'segmented',
          options: Object.keys(TYPES),
          optionLabels: TYPES,
        },
      ],
    },
    ...(straight
      ? [layoutGroup(node, nodes, context), segmentsGroup(node, nodes, context)]
      : [geometryGroup(node)]),
    ...arrivalGroups(node, nodes, context),
    ...surfaceGroup(node, nodes, context),
    ...sizingGroups(node, nodes, context),
    {
      label: 'Construction',
      fields: [
        ...(straight ? structureFields(node, flights, context) : []),
        ...constructionFields(node, { structured: straight && Boolean(node.structure) }),
      ],
    },
    ...railingGroups(node),
    {
      label: 'Position',
      fields: [
        { key: 'position', kind: 'vec3' },
        {
          key: 'rotation',
          kind: 'number',
          label: /* i18n */ { id: 'node.stair.panel.rotation', message: 'Rotation' },
          unit: 'rad',
          min: -Math.PI,
          max: Math.PI,
          step: Math.PI / 180,
        },
      ],
    },
  ]
}

function stairValue(node: StairNode, key: string, context: Context): unknown {
  const nodes = context.sceneApi.nodes() as Nodes
  if (key.startsWith(LAYOUT))
    return layoutChoice(stairSegments(node, nodes), context.view)[
      key.slice(LAYOUT.length) as keyof LayoutChoice
    ]
  if (key.startsWith(TARGET))
    return measured(node, nodes).targets[key.slice(TARGET.length) as 'targetGoing']
  switch (key) {
    case 'stairType':
      return node.stairType ?? 'straight'
    case 'layout':
      return standingLayout(node, nodes, layoutChoice(stairSegments(node, nodes), context.view))
    case 'fromLevelId':
      return resolveStairFromLevelId(nodes, node)
    case 'destination':
      return (
        deckOf(node, nodes)?.id ??
        resolveStairToLevelId(nodes, node, resolveStairFromLevelId(nodes, node))
      )
    case 'riseMode':
      return node.totalRise == null ? 'follows' : 'custom'
    case 'autoSurfaceSnap':
      return node.autoSurfaceSnap !== false
    case 'slabOpeningMode':
    case 'topLandingMode':
      return node[key] ?? 'none'
    case 'sweep':
      return Math.abs(node.sweepAngle)
    case 'sweepDirection':
      return node.sweepAngle < 0 ? 'negative' : 'positive'
    case 'stepCount':
      return Math.max(2, Math.round(node.stepCount ?? 10))
  }
  return (
    constructionValue(node, key) ??
    structureValue(node, key) ??
    railingValue(node, key) ??
    (node as ParamValues)[key]
  )
}

/** The stored fields an edit writes on the stair; null for one that is not a plain field edit. */
export function stairInspectorPatch(
  node: StairNode,
  patch: ParamValues,
  nodes: Nodes,
): Partial<StairNode> | null {
  const [key] = Object.keys(patch)
  if (!key || key === 'layout' || key === 'stairType' || key.startsWith(LAYOUT)) return null
  const value = patch[key]
  if (key.startsWith(TARGET))
    return {
      designTargets: { ...measured(node, nodes).targets, [key.slice(TARGET.length)]: value },
    }
  switch (key) {
    case 'fromLevelId': {
      if (value == null) return { fromLevelId: null }
      const fromLevelId = String(value)
      const to = resolveStairDestinationLevel({ fromLevelId, nodes })
      return { fromLevelId, toLevelId: to?.toLevel.id ?? fromLevelId }
    }
    case 'destination':
      return getStairDestinationUpdates(node, nodes[String(value)], String(value))
    case 'riseMode':
      return { totalRise: value === 'custom' ? resolveStairTotalRise(node, nodes) : undefined }
    case 'slabOpeningMode': {
      if (value !== 'destination') return { slabOpeningMode: 'none' }
      // A stair that names no floor yet names the ones it opens between.
      const fromLevelId = resolveStairFromLevelId(nodes, node)
      const to =
        !node.toLevelId || node.toLevelId === fromLevelId
          ? resolveStairDestinationLevel({ fromLevelId, nodes })?.toLevel.id
          : undefined
      return {
        slabOpeningMode: 'destination',
        ...(fromLevelId && { fromLevelId }),
        ...(to && { toLevelId: to }),
      }
    }
    case 'sweep':
      return { sweepAngle: (Math.sign(node.sweepAngle) || 1) * Number(value) }
    case 'sweepDirection':
      return { sweepAngle: Math.abs(node.sweepAngle) * (value === 'negative' ? -1 : 1) }
    case 'stepCount':
      return { stepCount: Math.max(2, Math.round(Number(value))) }
  }
  return (
    constructionPatch(node, patch) ??
    structurePatch(node, patch) ??
    railingPatch(node, patch) ??
    (patch as Partial<StairNode>)
  )
}

/** The flights that share out a rise with their stair. */
function riseFollowers(node: StairNode, patch: Partial<StairNode>, nodes: Nodes) {
  if (typeof patch.totalRise !== 'number') return []
  const result = attempt(() => planStairRiseEdit(node, patch.totalRise!, nodes))
  return 'plan' in result ? result.plan.slice(1) : []
}

/** A plan's fields for a node that stands: who it is and what it belongs to are not the plan's. */
function storedFields(node: StairNode | StairSegmentNode): Partial<AnyNode> {
  const kept = ['id', 'type', 'object', 'parentId', 'containedIn', 'partOf', 'hostedBy']
  return Object.fromEntries(
    Object.entries(node).filter(([field]) => !kept.includes(field)),
  ) as Partial<AnyNode>
}

function commitStairEdit(node: StairNode, patch: ParamValues, context: Context): void {
  const { sceneApi } = context
  const nodes = sceneApi.nodes() as Nodes
  const id = node.id as AnyNodeId
  const [key] = Object.keys(patch)
  if (key?.startsWith(LAYOUT)) {
    const choice = layoutChoice(stairSegments(node, nodes), context.view)
    context.setView?.({ layout: { ...choice, [key.slice(LAYOUT.length)]: patch[key] } })
    return
  }
  if ('stairType' in patch) {
    const { updates, segment } = getStairTypeChange(node, patch.stairType as StairType, nodes)
    sceneApi.applyChanges!({
      update: [{ id, data: updates }],
      create: segment ? [{ node: segment, parentId: id }] : [],
    })
    return
  }
  if ('layout' in patch) {
    const choice = layoutChoice(stairSegments(node, nodes), context.view)
    const result = planLayout(node, nodes, patch.layout as StairLayoutPreset, choice)
    if (!('plan' in result)) return
    const { stair, segments, removeIds } = result.plan
    sceneApi.applyChanges!({
      create: segments
        .filter((segment) => !nodes[segment.id])
        .map((segment) => ({ node: segment, parentId: id })),
      update: [
        ...segments
          .filter((segment) => nodes[segment.id])
          .map((segment) => ({
            id: segment.id as AnyNodeId,
            data: { ...storedFields(segment), winder: segment.winder } as Partial<AnyNode>,
          })),
        { id, data: storedFields(stair) },
      ],
      delete: removeIds as AnyNodeId[],
    })
    return
  }
  const data = stairInspectorPatch(node, patch, nodes)
  if (data) sceneApi.applyChanges!({ update: [{ id, data }, ...riseFollowers(node, data, nodes)] })
}

function stairActions(node: StairNode, { sceneApi }: Context): ParamAction<StairNode>[] {
  const id = node.id as AnyNodeId
  const sizing = (stair: StairNode, run: boolean) =>
    attempt(() => planStairSizingEdit(stair, sceneApi.nodes() as Nodes, run))
  const fit = (label: ParamText, run: boolean): ParamAction<StairNode> => ({
    label,
    enabledIf: (current) => 'plan' in sizing(current, run),
    onClick: (current) => {
      const result = sizing(current, run)
      if ('plan' in result) sceneApi.applyChanges!({ update: result.plan })
    },
  })
  return [
    fit(
      /* i18n */ { id: 'node.stair.panel.fitUniformRisers', message: 'Fit uniform risers' },
      false,
    ),
    fit(
      /* i18n */ { id: 'node.stair.panel.fitRisersAndGoing', message: 'Fit risers and going' },
      true,
    ),
    ...turnActions<StairNode>((current, turned) => sceneApi.update(id, turned(current))),
  ]
}

export const stairTarget: ParametricTarget<StairNode> = {
  groups: stairGroups,
  value: stairValue,
  preview: (node, patch, { sceneApi }) =>
    stairInspectorPatch(node, patch, sceneApi.nodes() as Nodes),
  previewOverrides: (node, patch, { sceneApi }) => {
    const nodes = sceneApi.nodes() as Nodes
    return riseFollowers(node, stairInspectorPatch(node, patch, nodes) ?? {}, nodes).map(
      ({ id, data }) => [id, data] as const,
    )
  },
  commit: commitStairEdit,
  actions: stairActions,
}
