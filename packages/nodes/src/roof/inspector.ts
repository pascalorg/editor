import {
  type AnyNode,
  type AnyNodeId,
  getRoofSegmentDeckReach,
  getSegmentSlopeFrame,
  isGlazedRoofSegment,
  isRoofOnStoreyWalls,
  type LevelNode,
  nodeRegistry,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamListItem,
  type ParamText,
  type ParamValues,
  planRoofsOffStorey,
  type RoofNode,
  type RoofSegmentNode,
  roofLevelAbove,
  roofTypeHasRakes,
  type SceneApi,
  supportsRoofGlazing,
} from '@pascal-app/core'
import {
  nodeLabelDescriptor,
  parametricNodeUpdates,
  roofRefusalWords,
  triggerSFX,
  turnActions,
  useEditor,
  useFloorplanMode,
} from '@pascal-app/editor'
import { useViewer } from '@pascal-app/viewer'
import { isFittedPlane } from '../roof-segment/resize-limits'
import { childListField } from '../shared/child-list'
import { lengthText, levelText, noticesField } from '../shared/inspector-copy'
import {
  glazingFieldValue,
  glazingGroups,
  glazingPanelView,
  glazingPatch,
  roofSystemField,
} from './glazing-fields'
import { commitSeatedRoofEdit } from './roof-level-target'

type Nodes = Readonly<Record<string, AnyNode>>
type Context = ParametricTargetContext

/** The features a roof's planes take, in the order they are offered. */
const ELEMENTS = ['chimney', 'dormer', 'skylight', 'solar-panel', 'roof-vent', 'cupola', 'gutter']

const FORMS = /* i18n */ {
  id: 'node.roof.panel.segmentType',
  message:
    '{roofType, select, hip {Hip} gable {Gable} shed {Shed} gambrel {Gambrel} dutch {Dutch} mansard {Mansard} flat {Flat} conical {Conical} barrel {Barrel} other {Roof}}',
}

export const roofSegments = (roof: RoofNode, nodes: Nodes): RoofSegmentNode[] =>
  (roof.children ?? [])
    .map((id) => nodes[id])
    .filter((child): child is RoofSegmentNode => child?.type === 'roof-segment')

/** The planes the roof sets together. A fitted sheet holds its own edges, and glass would lose its outline. */
const drawnSegments = (roof: RoofNode, nodes: Nodes) =>
  roofSegments(roof, nodes).filter((segment) => !isFittedPlane(segment))

/** The eave and gable overhangs in plan, past the walls' outside faces, as a segment shows them. */
const reachPastWall = (segment: RoofSegmentNode, axis: 'x' | 'z') =>
  getRoofSegmentDeckReach(segment)[axis] - segment.wallThickness / 2
const eaved = (segments: readonly RoofSegmentNode[]) =>
  segments.filter((segment) => segment.roofType !== 'barrel')
const raked = (segments: readonly RoofSegmentNode[]) =>
  segments.filter((segment) => roofTypeHasRakes(segment.roofType))

type Overhang = 'eaveOverhang' | 'gableOverhang'
const isOverhang = (key: string): key is Overhang =>
  key === 'eaveOverhang' || key === 'gableOverhang'
/** How far each plane that has such an edge reaches past its walls. */
const overhangs = (segments: readonly RoofSegmentNode[], key: Overhang) =>
  key === 'eaveOverhang'
    ? eaved(segments).map((segment) => reachPastWall(segment, 'z'))
    : raked(segments).map((segment) => reachPastWall(segment, 'x'))

/** Arms a drawing or placement tool from the roof. */
function arm(tool: string) {
  triggerSFX('sfx:item-pick')
  const editor = useEditor.getState()
  editor.setTool(tool)
  if (editor.mode !== 'build') editor.setMode('build')
}

// ─── The planes together ─────────────────────────────────────────────

/** The system and glazing rows act on every plane at once; one of its panels is a plane's own. */
function systemGroups(
  segments: readonly RoofSegmentNode[],
  context: Context,
): ParamGroup<ParamValues>[] {
  const [first] = segments
  if (!first) return []
  const glazed = isGlazedRoofSegment(first)
  const mixed = segments.some((segment) => isGlazedRoofSegment(segment) !== glazed)
  // The plane glazing does not fit speaks for them all.
  const field = roofSystemField(segments.find((segment) => !supportsRoofGlazing(segment)) ?? first)
  return [
    {
      label: 'Roof system',
      fields: [
        {
          ...field,
          ...(mixed && field.kind === 'enum' && { options: ['standard', 'glazed'] }),
        } as ParamField<ParamValues>,
        ...noticesField('together', [
          ...(mixed
            ? [
                {
                  key: 'mixed',
                  label: /* i18n */ {
                    id: 'node.roof.glazingPanel.chooseOneRoofSystemToEdit',
                    message: 'Choose one roof system to edit settings for all selected segments.',
                  },
                },
              ]
            : []),
          ...(segments.length > 1
            ? [
                {
                  key: 'all',
                  label: /* i18n */ {
                    id: 'node.roof.glazingPanel.changesApplyToAllLengthRoof',
                    message: 'Changes apply to all {length} roof segments.',
                    values: { length: segments.length },
                  },
                },
              ]
            : []),
        ]),
      ],
    },
    ...(glazed && !mixed
      ? glazingGroups(first, context).filter(
          (group) => segments.length === 1 || !group.fields.some(({ key }) => key === 'panel.face'),
        )
      : []),
  ]
}

function eavesGroup(segments: readonly RoofSegmentNode[]): ParamGroup<ParamValues>[] {
  const overhang = (key: string, label: ParamText, max: number): ParamField<ParamValues> => ({
    key,
    kind: 'number',
    label,
    unit: 'm',
    min: 0,
    max,
    step: 0.05,
    precision: 2,
  })
  if (!eaved(segments).length) return []
  return [
    {
      label: 'Eaves',
      fields: [
        overhang(
          'eaveOverhang',
          /* i18n */ { id: 'node.roof.panel.eaveOverhang', message: 'Eave overhang' },
          1,
        ),
        ...(raked(segments).length
          ? [
              overhang(
                'gableOverhang',
                /* i18n */ { id: 'node.roof.panel.gableOverhang', message: 'Gable overhang' },
                3,
              ),
            ]
          : []),
      ],
    },
  ]
}

/** What an edit writes on each plane; empty for an edit of the roof itself. */
function planeWrites(
  roof: RoofNode,
  patch: ParamValues,
  { sceneApi, ...context }: Context,
): { id: AnyNodeId; data: Partial<AnyNode> }[] {
  const segments = drawnSegments(roof, sceneApi.nodes())
  const write = (
    planes: readonly RoofSegmentNode[],
    data: (segment: RoofSegmentNode) => Partial<RoofSegmentNode> | null,
  ) =>
    planes.flatMap((segment) => {
      const fields = data(segment)
      return fields ? [{ id: segment.id as AnyNodeId, data: fields as Partial<AnyNode> }] : []
    })
  if ('eaveOverhang' in patch)
    return write(eaved(segments), (segment) => ({
      overhang: Number(patch.eaveOverhang) / getSegmentSlopeFrame(segment).cosTheta,
    }))
  if ('gableOverhang' in patch)
    return write(raked(segments), () => ({ gableOverhang: Number(patch.gableOverhang) }))
  // Glass goes on every plane or on none: a roof is one system.
  if (patch.roofSystem === 'glazed' && !segments.every(supportsRoofGlazing)) return []
  return write(segments, (segment) => glazingPatch(segment, patch, context))
}

// ─── Level and features ──────────────────────────────────────────────

/** A roof on the walls of the storey holding it hides that storey's plan: where it would go. */
function offStorey(roof: RoofNode, context: Context) {
  const nodes = context.sceneApi.nodes()
  if (!isRoofOnStoreyWalls(nodes as Record<string, AnyNode>, roof.id)) return null
  const level = nodes[roof.parentId!] as LevelNode
  const above = roofLevelAbove(nodes as Record<string, AnyNode>, level.id)
  if (above.kind === 'refuse') return null
  const count = level.children.filter((id) =>
    isRoofOnStoreyWalls(nodes as Record<string, AnyNode>, id),
  ).length
  return {
    storey: levelText(level, context),
    count,
    label:
      above.kind === 'roof'
        ? /* i18n */ {
            id: 'node.roof.panel.moveToTheRoofLevel',
            message: 'Move to the roof level',
          }
        : /* i18n */ {
            id: 'node.roof.panel.moveToLevel',
            message: 'Move to {level}',
            values: { level: levelText(above.level, context) },
          },
  }
}

function moveOffStorey(roof: RoofNode, sceneApi: SceneApi) {
  if (!roof.parentId) return
  const move = planRoofsOffStorey(sceneApi.nodes(), roof.parentId)
  if (!move) return
  if ('kind' in move) {
    useFloorplanMode.getState().showNotice(roofRefusalWords(move))
    return
  }
  triggerSFX('sfx:item-place')
  sceneApi.applyChanges?.({
    create: move.changes.create.map(({ node, parentId }) => ({
      node,
      parentId: parentId as AnyNodeId | undefined,
    })),
    update: move.changes.update.map(({ id, data }) => ({ id: id as AnyNodeId, data })),
  })
  // The storey in view hides the levels above it: the selection follows the roof up.
  useViewer
    .getState()
    .setSelection({ levelId: move.plan.levelId as LevelNode['id'], selectedIds: [roof.id] })
}

const labelOf = (kind: string, english?: string): ParamText =>
  nodeLabelDescriptor(kind, english ?? nodeRegistry.get(kind)?.presentation?.label ?? kind)

function elementsGroup(
  segments: readonly RoofSegmentNode[],
  nodes: Nodes,
  { select }: Context,
): ParamGroup<ParamValues> {
  const numbers = new Map<string, number>()
  const items = segments
    .flatMap((segment) => segment.children ?? [])
    .flatMap((id): ParamListItem[] => {
      const node = nodes[id]
      const definition = node && nodeRegistry.forNode(node)
      if (!definition?.capabilities.roofAccessory) return []
      const kind = labelOf(definition.kind, definition.presentation?.label)
      const number = (numbers.get(definition.kind) ?? 0) + 1
      numbers.set(definition.kind, number)
      return [
        {
          key: node!.id,
          label: node!.name
            ? /* i18n */ {
                id: 'node.panel.name',
                message: '{name}',
                values: { name: node!.name },
              }
            : /* i18n */ {
                id: 'node.numberedName',
                message: '{kind} {number}',
                values: { kind, number },
              },
          detail: kind,
          onSelect: () => select(node!.id as AnyNodeId),
        },
      ]
    })
  return {
    label: 'Elements',
    fields: [
      {
        key: 'elements',
        kind: 'list',
        items,
        add: ELEMENTS.map((kind) => ({
          label: /* i18n */ {
            id: 'node.roof.panel.addElement',
            message: 'Add {element}',
            values: { element: labelOf(kind) },
          },
          onClick: () => arm(kind),
        })),
      },
    ],
  }
}

function roofGroups(roof: RoofNode, context: Context): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes()
  const segments = roofSegments(roof, nodes)
  const drawn = drawnSegments(roof, nodes)
  const move = offStorey(roof, context)
  return [
    ...systemGroups(drawn, context),
    ...(move
      ? [
          {
            label: 'Level',
            fields: noticesField('level', [
              {
                key: 'level',
                label: /* i18n */ {
                  id: 'node.roof.panel.onStoreyWalls',
                  message:
                    "On {storey} with its walls, so it hides that floor's plan in solo and exploded views.{roofs, plural, =0 {} =1 {} other { The floor's {roofCount} roofs move together.}}",
                  values: {
                    storey: move.storey,
                    roofs: move.count,
                    roofCount: String(move.count),
                  },
                },
              },
            ]),
          },
        ]
      : []),
    {
      label: 'Segments',
      fields: [
        childListField('children', roof, segments, context, {
          detail: (segment) =>
            isFittedPlane(segment)
              ? `${segment.pitch.toFixed(1)}°`
              : { ...FORMS, values: { roofType: segment.roofType } },
          add: [
            {
              label: /* i18n */ { id: 'node.roof.panel.drawSegment', message: 'Draw Segment' },
              // Arming a tool ends the selection, and the drawing joins the roof that is selected.
              onClick: () => {
                arm('roof')
                context.select(roof.id as AnyNodeId)
              },
            },
          ],
        }),
      ],
    },
    ...eavesGroup(drawn),
    elementsGroup(segments, nodes, context),
    {
      label: 'Position',
      fields: [
        ...(roof.support?.kind === 'roof'
          ? []
          : [
              {
                key: 'support',
                kind: 'enum',
                display: 'segmented',
                label: /* i18n */ { id: 'node.roof.panel.height', message: 'Height' },
                options: ['walls', 'level'],
                optionLabels: {
                  walls: /* i18n */ {
                    id: 'node.roof.panel.followsWalls',
                    message: 'Follows walls',
                  },
                  level: /* i18n */ { id: 'node.roof.panel.custom', message: 'Custom' },
                },
                ...(roof.support?.kind === 'walls' && {
                  hint: /* i18n */ {
                    id: 'node.panel.currently',
                    message: 'Currently {value}',
                    values: {
                      value: lengthText(roof.position[1], context),
                    },
                  },
                }),
              } as const,
            ]),
        { key: 'position', kind: 'vec3' },
        {
          key: 'rotation',
          kind: 'number',
          label: /* i18n */ { id: 'node.roof.panel.rotation', message: 'Rotation' },
          unit: 'rad',
          min: -Math.PI,
          max: Math.PI,
          step: Math.PI / 180,
        },
      ],
    },
  ]
}

function roofValue(roof: RoofNode, key: string, context: Context): unknown {
  if (key === 'support') return roof.support?.kind === 'walls' ? 'walls' : 'level'
  const segments = drawnSegments(roof, context.sceneApi.nodes())
  if (isOverhang(key)) return overhangs(segments, key)[0]
  const glazing = segments[0] && glazingFieldValue(segments[0], key, context)
  return glazing ?? (roof as ParamValues)[key]
}

/** The stored fields an edit writes on the roof itself; null for one its planes hold. */
export function roofInspectorPatch(roof: RoofNode, patch: ParamValues): Partial<RoofNode> | null {
  const [key] = Object.keys(patch)
  switch (key) {
    case 'support':
      return { support: { kind: patch.support === 'walls' ? 'walls' : 'level' } }
    case 'position': {
      const position = patch.position as RoofNode['position']
      // Its own height takes it off the walls, as the move handle does.
      const lifted = Math.abs(position[1] - roof.position[1]) > 1e-4
      return {
        position,
        ...(roof.support?.kind === 'walls' && lifted && { support: { kind: 'level' as const } }),
      }
    }
    case 'rotation':
      return { rotation: Number(patch.rotation) }
  }
  return null
}

/** Moved or turned onto the walls that carry it, a roof goes to the level above them. */
const writeRoof = (id: AnyNodeId, data: Partial<RoofNode>) =>
  commitSeatedRoofEdit(parametricNodeUpdates(id, data), id)

function roofActions(roof: RoofNode, context: Context): ParamAction<RoofNode>[] {
  const move = offStorey(roof, context)
  return [
    ...(move
      ? [{ label: move.label, onClick: (node: RoofNode) => moveOffStorey(node, context.sceneApi) }]
      : []),
    ...turnActions<RoofNode>((current, turned) =>
      writeRoof(current.id as AnyNodeId, turned(current)),
    ),
  ]
}

export const roofTarget: ParametricTarget<RoofNode> = {
  groups: roofGroups,
  value: roofValue,
  mixed: (roof, key, context) => {
    const segments = drawnSegments(roof, context.sceneApi.nodes())
    if (isOverhang(key)) {
      const reaches = overhangs(segments, key)
      return reaches.some((reach) => Math.abs(reach - reaches[0]!) > 1e-4)
    }
    const values = segments.map((segment) =>
      JSON.stringify(glazingFieldValue(segment, key, context) ?? null),
    )
    return values.some((value) => value !== values[0])
  },
  preview: roofInspectorPatch,
  previewOverrides: (roof, patch, context) =>
    glazingPanelView(patch)
      ? []
      : planeWrites(roof, patch, context).map(({ id, data }) => [id, data] as const),
  commit: (roof, patch, context) => {
    const pick = glazingPanelView(patch)
    if (pick) {
      context.setView?.(pick)
      return
    }
    const id = roof.id as AnyNodeId
    const own = roofInspectorPatch(roof, patch)
    if (own) {
      writeRoof(id, own)
      return
    }
    const planes = planeWrites(roof, patch, context)
    if (planes.length) commitSeatedRoofEdit(planes, id)
  },
  actions: roofActions,
}
