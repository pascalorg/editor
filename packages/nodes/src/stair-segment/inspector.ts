import {
  type AnyNode,
  type AnyNodeId,
  isNativeStair,
  type ParamAction,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  planStairFlightHeightEdit,
  resolveStairTotalRise,
  type StairNode,
  type StairSegmentNode,
  stairSegmentConstructionError,
  stairSegmentDetailError,
} from '@pascal-app/core'
import { turnActions } from '@pascal-app/editor'
import { noticesField } from '../shared/inspector-copy'
import { constructionFields, constructionPatch, constructionValue } from '../stair/body-fields'

type Nodes = Readonly<Record<string, AnyNode>>
const WINDER = 'winder.'

const stairOf = (node: StairSegmentNode, nodes: Nodes): StairNode | undefined => {
  const parent = node.parentId ? nodes[node.parentId] : undefined
  return isNativeStair(parent) ? parent : undefined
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
  step: 0.1,
  precision: 2,
  ...more,
})

function winderFields(node: StairSegmentNode): ParamField<ParamValues>[] {
  if (!node.winder) return []
  return [
    {
      key: `${WINDER}turn`,
      kind: 'enum',
      display: 'segmented',
      options: ['left', 'right'],
      optionLabels: {
        left: /* i18n */ { id: 'node.stairSegment.panel.leftTurn', message: 'Left turn' },
        right: /* i18n */ { id: 'node.stairSegment.panel.rightTurn', message: 'Right turn' },
      },
    },
    length(
      `${WINDER}innerGap`,
      /* i18n */ { id: 'node.stairSegment.panel.innerGap', message: 'Inner gap' },
      { min: 0, step: 0.05 },
    ),
    length(
      `${WINDER}walkingLineOffset`,
      /* i18n */ {
        id: 'node.stairSegment.panel.walkingLineOffset',
        message: 'Walking line offset',
      },
      { max: node.width, step: 0.05 },
    ),
    {
      key: `${WINDER}division`,
      kind: 'enum',
      display: 'segmented',
      options: ['equal-going', 'equal-angle'],
      optionLabels: {
        'equal-going': /* i18n */ {
          id: 'node.stairSegment.panel.equalGoing',
          message: 'Equal going',
        },
        'equal-angle': /* i18n */ {
          id: 'node.stairSegment.panel.equalAngle',
          message: 'Equal angle',
        },
      },
    },
  ]
}

function segmentGroups(
  node: StairSegmentNode,
  { sceneApi }: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const stair = stairOf(node, sceneApi.nodes())
  const flight = node.segmentType === 'stair'
  const problem = stairSegmentDetailError(node) ?? stairSegmentConstructionError(node, stair)
  const body = node.construction ?? stair?.construction
  return [
    {
      label: 'Type',
      fields: [
        {
          key: 'segmentType',
          kind: 'enum',
          display: 'segmented',
          options: ['stair', 'landing'],
          optionLabels: {
            stair: /* i18n */ { id: 'node.stairSegment.panel.flight', message: 'Flight' },
            landing: /* i18n */ { id: 'node.stairSegment.panel.landing', message: 'Landing' },
          },
        },
        ...noticesField('problem', problem ? [{ key: 'problem', label: problem }] : []),
      ],
    },
    // The first part stands where the stair does; the others leave the one before.
    ...(stair && stair.children?.[0] !== node.id
      ? [
          {
            label: 'Attachment',
            fields: [
              {
                key: 'attachmentSide',
                kind: 'enum',
                display: 'segmented',
                options: ['front', 'left', 'right'],
                optionLabels: {
                  front: /* i18n */ { id: 'node.stairSegment.panel.front', message: 'Front' },
                  left: /* i18n */ { id: 'node.stairSegment.panel.left', message: 'Left' },
                  right: /* i18n */ { id: 'node.stairSegment.panel.right', message: 'Right' },
                },
              },
            ],
          } satisfies ParamGroup<ParamValues>,
        ]
      : []),
    ...(flight
      ? [
          {
            label: 'Flight shape',
            fields: [
              {
                key: 'shape',
                kind: 'enum',
                display: 'segmented',
                options: ['straight', 'winder'],
                optionLabels: {
                  straight: /* i18n */ {
                    id: 'node.stairSegment.panel.straight',
                    message: 'Straight',
                  },
                  winder: /* i18n */ { id: 'node.stairSegment.panel.winder', message: 'Winder' },
                },
              },
              ...winderFields(node),
            ],
          } satisfies ParamGroup<ParamValues>,
        ]
      : []),
    {
      label: 'Dimensions',
      fields: [
        length('width', /* i18n */ { id: 'node.stairSegment.panel.width', message: 'Width' }),
        ...(node.winder
          ? []
          : [
              length(
                'length',
                /* i18n */ { id: 'node.stairSegment.panel.length', message: 'Length' },
              ),
            ]),
        ...(flight
          ? [
              {
                ...length(
                  'height',
                  /* i18n */ { id: 'node.stairSegment.panel.height', message: 'Height' },
                ),
                // Its stair would hand the level's height straight back: the edit makes it its own.
                ...(stair?.totalRise == null &&
                  stair && {
                    hint: /* i18n */ {
                      id: 'node.stairSegment.panel.editingSwitchesTheStairToCustom',
                      message: 'Editing switches the stair to Custom rise',
                    },
                  }),
              },
              {
                key: 'stepCount',
                kind: 'number',
                label: /* i18n */ { id: 'node.stairSegment.panel.steps', message: 'Steps' },
                min: 2,
                step: 1,
              } as const,
            ]
          : []),
      ],
    },
    {
      label: 'Structure',
      fields: [
        ...constructionFields(node, {
          inherited: stair?.construction,
          structured: Boolean(stair?.structure),
        }),
        ...(body
          ? []
          : [
              {
                key: 'fillToFloor',
                kind: 'boolean',
                label: /* i18n */ {
                  id: 'node.stairSegment.panel.fillToFloor',
                  message: 'Fill to floor',
                },
              } as const,
              ...(node.fillToFloor
                ? []
                : [
                    length(
                      'thickness',
                      /* i18n */ {
                        id: 'node.stairSegment.panel.thickness',
                        message: 'Thickness',
                      },
                      { step: 0.05 },
                    ),
                  ]),
            ]),
      ],
    },
  ]
}

function segmentValue(
  node: StairSegmentNode,
  key: string,
  { sceneApi }: ParametricTargetContext,
): unknown {
  if (key === 'shape') return node.winder ? 'winder' : 'straight'
  if (key.startsWith(WINDER)) return node.winder?.[key.slice(WINDER.length) as 'turn']
  return (
    constructionValue(node, key, stairOf(node, sceneApi.nodes())?.construction) ??
    (node as ParamValues)[key]
  )
}

/** The stored fields an edit writes on the segment; its stair's come from the flight planner. */
export function segmentInspectorPatch(
  node: StairSegmentNode,
  patch: ParamValues,
  nodes: Nodes,
): Partial<StairSegmentNode> | null {
  const [key] = Object.keys(patch)
  if (!key) return null
  const value = patch[key]
  const stair = stairOf(node, nodes)
  if (key.startsWith(WINDER))
    return node.winder ? { winder: { ...node.winder, [key.slice(WINDER.length)]: value } } : null
  switch (key) {
    case 'segmentType':
      return value === 'landing'
        ? { segmentType: 'landing', winder: undefined, height: 0, stepCount: 0, length: 1 }
        : {
            segmentType: 'stair',
            // The rise its stair has to make: a fixed one stops halfway up a tall storey.
            ...(stair && {
              height: resolveStairTotalRise(stair, nodes as Record<string, AnyNode>),
            }),
            stepCount: 10,
            length: 3,
          }
    case 'shape':
      return {
        winder:
          value === 'winder'
            ? {
                turn: 'left',
                innerGap: 0,
                walkingLineOffset: Math.min(0.5, node.width),
                division: 'equal-going',
              }
            : undefined,
      }
    case 'stepCount':
      return { stepCount: Math.round(Number(value)) }
  }
  return constructionPatch(node, patch, stair?.construction) ?? (patch as Partial<StairSegmentNode>)
}

/** What the stair writes with a flight's height: the rise it now makes, as the height arrow does. */
const riseWrites = (node: StairSegmentNode, patch: ParamValues, nodes: Nodes) =>
  typeof patch.height === 'number' && patch.height > 0
    ? planStairFlightHeightEdit(node, patch.height, nodes).slice(1)
    : []

function segmentActions(
  node: StairSegmentNode,
  { sceneApi }: ParametricTargetContext,
): ParamAction<StairSegmentNode>[] {
  if (!stairOf(node, sceneApi.nodes())) return []
  // The chain places a flight: what turns is its stair, as on R.
  return turnActions<StairSegmentNode>((current, turned) => {
    const stair = stairOf(current, sceneApi.nodes())
    if (stair) sceneApi.update(stair.id as AnyNodeId, turned(stair))
  })
}

export const stairSegmentTarget: ParametricTarget<StairSegmentNode> = {
  groups: segmentGroups,
  value: segmentValue,
  preview: (node, patch, { sceneApi }) => segmentInspectorPatch(node, patch, sceneApi.nodes()),
  previewOverrides: (node, patch, { sceneApi }) =>
    riseWrites(node, patch, sceneApi.nodes()).map(({ id, data }) => [id, data] as const),
  commit: (node, patch, { sceneApi }) => {
    const nodes = sceneApi.nodes()
    const data = segmentInspectorPatch(node, patch, nodes)
    if (!data) return
    sceneApi.applyChanges!({
      update: [{ id: node.id as AnyNodeId, data }, ...riseWrites(node, patch, nodes)],
    })
  },
  actions: segmentActions,
}
