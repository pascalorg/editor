import {
  type AnyNode,
  type AnyNodeId,
  formatLinearMeasurement,
  getClampedWallCurveOffset,
  getMaxWallCurveOffset,
  getWallCurveLength,
  hasOwnShape,
  type MessageDescriptor,
  normalizeWallCurveOffset,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamValues,
  WALL_CHAIR_RAIL_DEFAULT,
  WALL_CROWN_DEFAULT,
  WALL_SKIRTING_DEFAULT,
  type WallTrimProfile,
  wallTrimPatch,
} from '@pascal-app/core'
import { acceptEdit, editByHand } from '@pascal-app/editor'
import { noticesField } from '../shared/inspector-copy'
import { openingGroup } from '../shared/opening-fields'
import { resolveWallOpeningCeiling } from '../shared/wall-opening-ceiling'
import { assemblyFieldPatch, assemblyFieldValue, assemblyGroups } from './assembly-fields'
import {
  curtainCellGroups,
  curtainCellOf,
  curtainFieldPatch,
  curtainFieldValue,
  curtainGroups,
  pickCurtainCell,
} from './curtain-fields'
import { hasWallCurveBlockingChildren } from './curve-eligibility'
import { readWallLevel } from './edit-plan'
import { planWallEndMove } from './end-move'
import { WallFaceScriptRows, WallPaintRegionRows, WallTypesRow } from './inspector-rows'
import { wallBaseRepairPatch, wallTopIntent } from './intent'
import { buildWallLengthPatch } from './length-patch'
import { type WallReferenceValue, wallReferenceModel } from './panel-model'
import { railingFieldPatch, railingFieldValue, railingGroups } from './railing-fields'
import { railingWallTypePatch } from './railing-wall-panel-model'
import type { WallNode } from './schema'
import { trimBoundFields, trimBoundPatch, trimBoundValue } from './trim-bounds'

type Field = ParamField<ParamValues>
type Nodes = Record<AnyNodeId, AnyNode>
type TrimKey = 'skirting' | 'crown' | 'chairRail'

const REFERENCES: Record<WallReferenceValue, MessageDescriptor> = {
  outside: /* i18n */ { id: 'node.wall.reference.outside', message: 'Outside face' },
  center: /* i18n */ { id: 'node.wall.reference.center', message: 'Center' },
  inside: /* i18n */ { id: 'node.wall.reference.inside', message: 'Inside face' },
  left: /* i18n */ { id: 'node.wall.reference.left', message: 'Left' },
  right: /* i18n */ { id: 'node.wall.reference.right', message: 'Right' },
}

const FLAT: MessageDescriptor = /* i18n */ { id: 'node.wall.panel.flat', message: 'Flat' }
const OGEE: MessageDescriptor = /* i18n */ { id: 'node.wall.panel.ogee', message: 'Ogee' }

const TRIMS: Record<
  TrimKey,
  {
    section: string
    toggle: MessageDescriptor
    defaults: NonNullable<WallNode['skirting']>
    profiles: Partial<Record<WallTrimProfile, MessageDescriptor>>
  }
> = {
  skirting: {
    section: 'Skirting',
    toggle: /* i18n */ { id: 'node.wall.trim.skirting', message: 'Skirting' },
    defaults: WALL_SKIRTING_DEFAULT,
    profiles: {
      flat: FLAT,
      'base-modern': /* i18n */ { id: 'node.wall.panel.modern', message: 'Modern' },
      'base-colonial': /* i18n */ { id: 'node.wall.panel.colonial', message: 'Colonial' },
      'base-shoe': /* i18n */ { id: 'node.wall.panel.shoe', message: 'Shoe' },
      'base-ogee': OGEE,
    },
  },
  crown: {
    section: 'Crown molding',
    toggle: /* i18n */ { id: 'node.wall.trim.crown', message: 'Crown molding' },
    defaults: WALL_CROWN_DEFAULT,
    profiles: {
      flat: FLAT,
      'crown-cove': /* i18n */ { id: 'node.wall.panel.cove', message: 'Cove' },
      'crown-ogee': OGEE,
      'crown-craftsman': /* i18n */ { id: 'node.wall.panel.craft', message: 'Craft' },
      'crown-layered': /* i18n */ { id: 'node.wall.panel.layered', message: 'Layered' },
    },
  },
  chairRail: {
    section: 'Chair rail',
    toggle: /* i18n */ { id: 'node.wall.trim.chairRail', message: 'Chair rail' },
    defaults: WALL_CHAIR_RAIL_DEFAULT,
    profiles: {
      flat: FLAT,
      'rail-rounded': /* i18n */ { id: 'node.wall.panel.round', message: 'Round' },
      'rail-ogee': OGEE,
      'rail-picture': /* i18n */ { id: 'node.wall.panel.picture', message: 'Picture' },
      'rail-stepped': /* i18n */ { id: 'node.wall.panel.step', message: 'Step' },
    },
  },
}

const trimOf = (wall: WallNode, key: TrimKey) => ({ ...TRIMS[key].defaults, ...wall[key] })

function trimGroups(
  wall: WallNode,
  key: TrimKey,
  height: number,
  context: ParametricTargetContext,
): ParamGroup<ParamValues>[] {
  const { section, toggle, profiles } = TRIMS[key]
  const trim = trimOf(wall, key)
  const size = { kind: 'number', unit: 'm', step: 0.01 } as const
  return openingGroup(section, [
    { key: `${key}/enabled`, kind: 'boolean', label: toggle },
    ...(trim.enabled
      ? ([
          {
            key: `${key}/sides`,
            kind: 'enum',
            display: 'segmented',
            options: ['a', 'b', 'both'],
            optionLabels: {
              a: /* i18n */ { id: 'node.wall.panel.sideA', message: 'Side A' },
              b: /* i18n */ { id: 'node.wall.panel.sideB', message: 'Side B' },
              both: /* i18n */ { id: 'node.wall.panel.both', message: 'Both' },
            },
          },
          {
            key: `${key}/profile`,
            kind: 'enum',
            display: 'segmented',
            options: Object.keys(profiles),
            optionLabels: profiles as Record<string, MessageDescriptor>,
          },
          ...trimBoundFields(wall, key, trim, context),
          {
            ...size,
            key: `${key}/height`,
            min: 0.01,
            max: Math.max(0.05, height),
            label: /* i18n */ { id: 'node.wall.panel.height', message: 'Height' },
          },
          {
            ...size,
            step: 0.005,
            precision: 3,
            key: `${key}/proud`,
            min: 0.001,
            max: 0.2,
            label: /* i18n */ { id: 'node.wall.panel.depth', message: 'Depth' },
          },
          ...(key === 'chairRail'
            ? [
                {
                  ...size,
                  key: `${key}/offsetY`,
                  min: 0,
                  max: Math.max(0.05, height - trim.height),
                  default: 0,
                  label: /* i18n */ { id: 'node.wall.panel.offset', message: 'Offset' },
                },
              ]
            : []),
        ] satisfies Field[])
      : []),
  ])
}

function dimensionFields(
  wall: WallNode,
  nodes: Nodes,
  height: number,
  { display }: ParametricTargetContext,
): (Field | false)[] {
  const railing = wall.wallType === 'railing'
  const curtain = wall.wallType === 'curtain'
  const reference = wallReferenceModel([wall], nodes)
  const children = (wall.children ?? []).flatMap((id) => nodes[id as AnyNodeId] ?? [])
  const bend = Math.max(0.01, getMaxWallCurveOffset(wall))
  const metres = { kind: 'number', unit: 'm' } as const
  return [
    {
      ...metres,
      key: 'length',
      min: 0.1,
      max: 1000,
      step: 0.01,
      label: /* i18n */ { id: 'node.wall.panel.length', message: 'Length' },
    },
    // The guard's height is in the Railing rows, with the heights codes ask for.
    !railing && {
      ...metres,
      key: 'height',
      min: 0.1,
      max: 1000,
      step: 0.05,
      label: hasOwnShape(wall)
        ? /* i18n */ { id: 'node.wall.panel.highestPoint', message: 'Highest point' }
        : /* i18n */ { id: 'node.wall.panel.height', message: 'Height' },
      ...(wall.top == null && wall.height == null
        ? {
            hint: /* i18n */ {
              id: 'node.wall.panel.heightFollowsLevel',
              message: 'Follows the level. Setting it gives this wall its own height.',
            },
          }
        : {}),
    },
    !railing &&
      !wall.topProfile && {
        ...metres,
        key: 'endHeightOffset',
        min: -(height - 0.01),
        step: 0.1,
        precision: 2,
        default: 0,
        label: /* i18n */ { id: 'node.wall.panel.endHeightOffset', message: 'End height offset' },
      },
    !railing && {
      key: 'bottom',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.wall.panel.bottom', message: 'Bottom' },
      options: ['auto', 'terrain'],
      optionLabels: {
        auto: /* i18n */ { id: 'node.wall.panel.auto', message: 'Auto' },
        terrain: /* i18n */ { id: 'node.wall.panel.fillToTerrain', message: 'Fill to terrain' },
      },
      ...(wall.fillToTerrain
        ? {
            hint: /* i18n */ {
              id: 'node.wall.panel.extendsDownwardToMeetTheTerrain',
              message: 'Extends downward to meet the terrain. Height and top stay unchanged.',
            },
          }
        : {}),
    },
    // An assembly's layers own the total, so it is read here and edited there.
    !railing &&
      (wall.assembly && !curtain
        ? {
            key: 'assemblyThickness',
            kind: 'text',
            readOnly: true,
            label: /* i18n */ { id: 'node.wall.panel.thickness', message: 'Thickness' },
          }
        : {
            ...metres,
            key: 'thickness',
            min: 0.05,
            max: 1000,
            step: 0.01,
            precision: 3,
            label: curtain
              ? /* i18n */ { id: 'node.wall.panel.frameDepth', message: 'Frame depth' }
              : /* i18n */ { id: 'node.wall.panel.thickness', message: 'Thickness' },
          }),
    {
      key: 'reference',
      kind: 'enum',
      display: 'segmented',
      label: /* i18n */ { id: 'node.wall.panel.reference', message: 'Reference' },
      options: reference.options.map(({ value }) => value),
      optionLabels: REFERENCES,
    },
    ...(hasWallCurveBlockingChildren(children)
      ? noticesField('straight', [
          {
            key: 'straight',
            label: /* i18n */ {
              id: 'node.wall.panel.staysStraight',
              message:
                'This wall can’t be curved while it holds doors, windows or wall-hung items.',
            },
          },
        ])
      : [
          {
            ...metres,
            key: 'curveOffset',
            min: -bend,
            max: bend,
            step: 0.1,
            precision: display?.unit === 'imperial' ? 2 : 3,
            label: /* i18n */ { id: 'node.wall.panel.curve', message: 'Curve' },
          } as const,
        ]),
  ]
}

function wallGroups(wall: WallNode, context: ParametricTargetContext): ParamGroup<ParamValues>[] {
  const nodes = context.sceneApi.nodes() as Nodes
  if (curtainCellOf(wall, context.subId)) return curtainCellGroups(wall, nodes)
  const height = resolveWallOpeningCeiling(wall, nodes, 0)
  const type = wall.wallType ?? 'standard'
  return [
    ...openingGroup('Wall type', [
      {
        key: 'wallType',
        kind: 'enum',
        display: 'segmented',
        options: ['standard', 'curtain', 'railing'],
        optionLabels: {
          standard: /* i18n */ { id: 'node.wall.panel.standard', message: 'Standard' },
          curtain: /* i18n */ { id: 'node.wall.panel.curtainWall', message: 'Curtain wall' },
          railing: /* i18n */ { id: 'node.wall.panel.railing', message: 'Railing' },
        },
      },
    ]),
    ...(type === 'standard'
      ? assemblyGroups(wall, context, {
          key: 'wallTypes',
          kind: 'custom',
          component: WallTypesRow,
        })
      : []),
    ...openingGroup('Dimensions', dimensionFields(wall, nodes, height, context)),
    ...(type === 'curtain' ? curtainGroups(wall, context) : []),
    ...(type === 'railing' ? railingGroups(wall, context) : []),
    ...(type === 'standard'
      ? [
          ...openingGroup('Paint regions', [
            !!wall.faceRegions?.length && {
              key: 'faceRegions',
              kind: 'custom',
              component: WallPaintRegionRows,
            },
          ]),
          ...openingGroup('Scripted finish', [
            !!(wall.finishScripts?.a || wall.finishScripts?.b) && {
              key: 'finishScripts',
              kind: 'custom',
              component: WallFaceScriptRows,
            },
          ]),
          ...(Object.keys(TRIMS) as TrimKey[]).flatMap((key) =>
            trimGroups(wall, key, height, context),
          ),
        ]
      : []),
  ]
}

/** The stored fields a row's value stands for; null for a row that writes through a plan. */
export function wallFieldPatch(
  wall: WallNode,
  patch: ParamValues,
  context: ParametricTargetContext,
): Partial<WallNode> | null {
  const [key, value] = Object.entries(patch)[0] ?? []
  if (key === undefined) return null
  const [trimKey, property, index, bound] = key.split('/')
  if (trimKey! in TRIMS) {
    const trim = trimKey as TrimKey
    const data = bound
      ? trimBoundPatch(trimOf(wall, trim), index!, bound, value)
      : { [property!]: value }
    return wallTrimPatch(wall, trim, data)
  }
  switch (key) {
    case 'wallType':
      return value === 'railing'
        ? railingWallTypePatch(wall)
        : { wallType: value as WallNode['wallType'] }
    case 'length':
      return buildWallLengthPatch(wall, Number(value))
    case 'curveOffset':
      return { curveOffset: normalizeWallCurveOffset(wall, Number(value)) }
    // Filling down never pins the top; Auto elects the wall's base again.
    case 'bottom':
      return value === 'terrain'
        ? { fillToTerrain: true }
        : {
            fillToTerrain: undefined,
            ...wallBaseRepairPatch(wall, context.sceneApi.nodes()),
          }
    case 'height':
    case 'endHeightOffset':
    case 'thickness':
      return { [key]: Number(value) }
    case 'reference':
    case 'cell/column':
    case 'cell/row':
      return null
    default:
      return (
        assemblyFieldPatch(wall, key, value, context) ??
        curtainFieldPatch(wall, key, value, context) ??
        railingFieldPatch(wall, key, value)
      )
  }
}

let lengthened: { nodes: Nodes; of: string; edit: ReturnType<typeof planLength> } | null = null

/** A length is planned once for a wall as it stands: what is shown is what is asked about and written. */
function lengthEdit(wall: WallNode, data: Partial<WallNode>, nodes: Nodes) {
  const of = JSON.stringify([wall.id, data], (_, value) => (value === undefined ? '\0' : value))
  if (lengthened?.nodes !== nodes || lengthened.of !== of)
    lengthened = { nodes, of, edit: planLength(wall, data, nodes) }
  return lengthened.edit
}

/** A typed length is the drag of the wall's end that far; a curve keeps its shape. */
function planLength(wall: WallNode, { end, ...bend }: Partial<WallNode>, nodes: Nodes) {
  const level = end && readWallLevel(wall.id as AnyNodeId, nodes)
  if (!level) return null
  return planWallEndMove(level, 'end', end, { detached: false, exact: true, shape: bend })
}

export const wallInspector: ParametricTarget<WallNode> = {
  groups: wallGroups,
  value(wall, key, context) {
    const nodes = context.sceneApi.nodes() as Nodes
    const [trimKey, property, index, bound] = key.split('/')
    if (trimKey! in TRIMS) {
      const trim = trimOf(wall, trimKey as TrimKey)
      if (bound) return trimBoundValue(wall, trim, index!, bound)
      const value = trim[property as 'sides']
      return value === 'interior' ? 'a' : value === 'exterior' ? 'b' : value
    }
    switch (key) {
      case 'wallType':
        return wall.wallType ?? 'standard'
      case 'length':
        return getWallCurveLength(wall)
      case 'height':
        return wall.wallType === 'railing'
          ? railingFieldValue(wall, key)
          : wallTopIntent.currentHeight(wall, nodes)
      case 'bottom':
        return wall.fillToTerrain ? 'terrain' : 'auto'
      case 'thickness':
        return wall.thickness ?? 0.1
      case 'assemblyThickness':
        return formatLinearMeasurement(wall.thickness ?? 0.1, context.display?.unit ?? 'metric')
      case 'reference':
        return wallReferenceModel([wall], nodes).value ?? 'center'
      case 'curveOffset':
        return getClampedWallCurveOffset(wall)
      default:
        return (
          assemblyFieldValue(wall, key, context) ??
          curtainFieldValue(wall, key, context) ??
          railingFieldValue(wall, key) ??
          (wall as Record<string, unknown>)[key]
        )
    }
  },
  preview: wallFieldPatch,
  // What is joined to a wall that lengthens and what it carries move with it, as it is written.
  plan(wall, patch, context) {
    const data = wallFieldPatch(wall, patch, context)
    return data && lengthEdit(wall, data, context.sceneApi.nodes() as Nodes)
  },
  commit(node, patch, context) {
    const wall = context.sceneApi.get<WallNode>(node.id as AnyNodeId)
    if (!wall) return
    const [key, value] = Object.entries(patch)[0] ?? []
    if (key === 'reference') {
      wallReferenceModel([wall], context.sceneApi.nodes() as Nodes).apply(
        value as WallReferenceValue,
      )
      return
    }
    if (key === 'cell/column' || key === 'cell/row') {
      pickCurtainCell(wall, key, value, context.subId)
      return
    }
    const data = wallFieldPatch(wall, patch, context)
    const nodes = context.sceneApi.nodes() as Nodes
    const longer = data && lengthEdit(wall, data, nodes)
    if (longer) {
      acceptEdit(longer, nodes, () => context.sceneApi.applyChanges!(longer.changes))
      return
    }
    if (data)
      editByHand([{ id: wall.id as AnyNodeId, data: data as Partial<AnyNode> }], () =>
        context.sceneApi.update(wall.id as AnyNodeId, data as Partial<AnyNode>),
      )
  },
}
