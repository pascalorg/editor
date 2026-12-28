import {
  type AnyNodeId,
  getScaledDimensions,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
} from '@pascal-app/core'
import { turnActions } from '@pascal-app/editor'
import {
  computeScaleForDimension,
  type DimensionAxis,
  editableDimensionAxes,
  MAX_ITEM_SCALE,
  MIN_ITEM_SCALE,
  sameScale,
  type Vec3Tuple,
} from './dimensions'
import { PlacementNoticeRow } from './placement-notice-row'
import type { ItemNode } from './schema'

type Context = ParametricTargetContext
type Field = ParamField<ParamValues>

const SIZES: readonly { key: string; label: ParamText }[] = [
  { key: 'width', label: /* i18n */ { id: 'node.item.panel.width', message: 'Width' } },
  { key: 'height', label: /* i18n */ { id: 'node.item.panel.height', message: 'Height' } },
  { key: 'depth', label: /* i18n */ { id: 'node.item.panel.depth', message: 'Depth' } },
]
/** The rows of a stored triple, one an axis. */
const axesOf = (field: string) => ['X', 'Y', 'Z'].map((label) => ({ key: field + label, label }))
const POSITIONS = axesOf('position')
const ROTATIONS = axesOf('rotation')
const SCALES = axesOf('scale')

/** How far one drag moves or turns an item: it stays within reach of where it was. */
const REACH = 2
const TURN = Math.PI / 4
const DEGREE = Math.PI / 180

const axisOf = (entries: readonly { key: string }[], key: string): DimensionAxis | null => {
  const axis = entries.findIndex((entry) => entry.key === key)
  return axis < 0 ? null : (axis as DimensionAxis)
}

/** Whether the sides keep to each other: how the panel is turned, never saved. */
const locked = ({ view }: Context) => view?.lockProportions !== false

const LOCK: Field = {
  key: 'lockProportions',
  kind: 'boolean',
  label: /* i18n */ { id: 'node.item.panel.lockProportions', message: 'Lock proportions' },
}

const itemGroups = (item: ItemNode, context: Context): ParamGroup<ParamValues>[] => {
  const scale = (key: string, label: ParamText): Field => ({
    key,
    label,
    kind: 'number',
    min: MIN_ITEM_SCALE,
    max: MAX_ITEM_SCALE,
    step: 0.1,
    precision: 2,
  })
  const { dimensions } = item.asset
  const axes = editableDimensionAxes(dimensions)
  return [
    {
      label: 'Position',
      fields: [
        { key: 'placement', kind: 'custom', component: PlacementNoticeRow as never },
        ...POSITIONS.map(
          (row, axis): Field => ({
            ...row,
            kind: 'number',
            unit: 'm',
            min: item.position[axis]! - REACH,
            max: item.position[axis]! + REACH,
            step: 0.01,
          }),
        ),
      ],
    },
    {
      label: 'Rotation',
      // The main turn goes on from where it is; a tilt is read from upright.
      fields: ROTATIONS.map((row, axis): Field => {
        const turn = Math.round(item.rotation[axis]! / DEGREE) * DEGREE
        const [min, max] = axis === 1 ? [turn - TURN, turn + TURN] : [-Math.PI, Math.PI]
        return { ...row, kind: 'number', unit: 'rad', min, max, step: DEGREE }
      }),
    },
    {
      label: 'Scale',
      fields: [
        LOCK,
        ...(locked(context)
          ? [scale('scale', /* i18n */ { id: 'node.item.panel.xyz', message: 'XYZ' })]
          : SCALES.map(({ key, label }) => scale(key, label))),
      ],
    },
    ...(axes.length
      ? [
          {
            label: 'Dimensions',
            fields: [
              LOCK,
              ...axes.map(
                (axis): Field => ({
                  ...SIZES[axis]!,
                  kind: 'number',
                  unit: 'm',
                  min: dimensions[axis] * MIN_ITEM_SCALE,
                  max: dimensions[axis] * MAX_ITEM_SCALE,
                  step: 0.01,
                }),
              ),
            ],
          },
        ]
      : []),
  ]
}

/** What a row writes on the item; null where it changes nothing. */
function itemPatch(item: ItemNode, patch: ParamValues, context: Context): Partial<ItemNode> | null {
  const [key, value] = Object.entries(patch)[0] ?? []
  if (key === undefined || key === LOCK.key) return null
  const amount = Number(value)
  const set = (triple: Vec3Tuple, at: DimensionAxis) =>
    triple.map((old, axis) => (axis === at ? amount : old)) as Vec3Tuple
  const along = axisOf(POSITIONS, key)
  if (along !== null) return { position: set(item.position, along) }
  const about = axisOf(ROTATIONS, key)
  if (about !== null) return { rotation: set(item.rotation, about) }
  const side = axisOf(SIZES, key)
  const axis = axisOf(SCALES, key)
  const scale: Vec3Tuple | null =
    side !== null
      ? computeScaleForDimension(item.asset.dimensions, item.scale, side, amount, locked(context))
      : (item.scale.map((old, at) =>
          axis === null || axis === at ? Math.max(MIN_ITEM_SCALE, amount) : old,
        ) as Vec3Tuple)
  return scale && !sameScale(scale, item.scale) ? { scale } : null
}

/** The wall an item is cut into: built again as the item changes. */
const cutWall = (item: ItemNode) =>
  item.asset.attachTo === 'wall' ? (item.parentId as AnyNodeId | null) : null

const itemTarget: ParametricTarget<ItemNode> = {
  groups: itemGroups,
  value: (item, key, context) => {
    if (key === LOCK.key) return locked(context)
    if (key === 'scale') return item.scale[0]
    const side = axisOf(SIZES, key)
    if (side !== null) return Math.abs(getScaledDimensions(item)[side])
    for (const [rows, triple] of [
      [POSITIONS, item.position],
      [ROTATIONS, item.rotation],
      [SCALES, item.scale],
    ] as const) {
      const axis = axisOf(rows, key)
      if (axis !== null) return triple[axis]
    }
    return item[key as keyof ItemNode]
  },
  preview: itemPatch,
  previewOverrides: (item) => {
    const wall = cutWall(item)
    return wall ? [[wall, {}]] : []
  },
  commit: (item, patch, context) => {
    if (LOCK.key in patch) return context.setView?.(patch)
    const fields = itemPatch(item, patch, context)
    if (!fields) return
    context.sceneApi.update(item.id, fields)
    const wall = cutWall(item)
    if (wall) requestAnimationFrame(() => context.sceneApi.markDirty(wall))
  },
  actions: (_, { sceneApi }) =>
    turnActions<ItemNode>((item, turned) => sceneApi.update(item.id, turned(item))),
}

export const itemParametrics: ParametricDescriptor<ItemNode> = {
  groups: [],
  extractionGroups: ['Position', 'Rotation', 'Scale', 'Dimensions'].map((label) => ({
    label,
    fields: [],
  })),
  titledByNode: true,
  target: itemTarget,
}
