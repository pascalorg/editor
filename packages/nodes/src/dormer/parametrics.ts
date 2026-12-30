import {
  type AnyNode,
  type AnyNodeId,
  type ParametricDescriptor,
  type ParametricTarget,
  type ParametricTargetContext,
  type ParamField,
  type ParamGroup,
  type ParamText,
  type ParamValues,
  type RoofSegmentNode,
  relativeSurfaceFrame,
  resolveNodeSurfacePose,
  validateDormerPlacement,
  worldPoses,
} from '@pascal-app/core'
import { surfaceBindingAt } from '../shared/roof-vent-parametrics'
import type { DormerNode } from './schema'

type Context = ParametricTargetContext
type Vec3 = [number, number, number]

const ROOF_TYPES: Partial<Record<DormerNode['roofType'], ParamText>> = {
  gable: /* i18n */ { id: 'node.dormer.panel.gable', message: 'Gable' },
  hip: /* i18n */ { id: 'node.dormer.panel.hip', message: 'Hip' },
  shed: /* i18n */ { id: 'node.dormer.panel.shed', message: 'Shed' },
  gambrel: /* i18n */ { id: 'node.dormer.panel.gambrel', message: 'Gambrel' },
  dutch: /* i18n */ { id: 'node.dormer.panel.dutch', message: 'Dutch' },
  mansard: /* i18n */ { id: 'node.dormer.panel.mansard', message: 'Mansard' },
  flat: /* i18n */ { id: 'node.dormer.panel.flat', message: 'Flat' },
  conical: /* i18n */ { id: 'node.roofSegment.panel.conical', message: 'Conical' },
}
const HIGH_SIDES: Record<DormerNode['shedHighSide'], ParamText> = {
  back: /* i18n */ { id: 'node.dormer.panel.riseBack', message: 'Rise Back' },
  front: /* i18n */ { id: 'node.dormer.panel.riseFront', message: 'Rise Front' },
}

/** Where the roof planes stand in the building: a dormer is placed in it, and stored in its plane. */
function planes({ sceneApi }: Context) {
  const nodes = sceneApi.nodes()
  const poses = worldPoses(nodes, { explicitParents: true, builtinOnly: true })
  const of = (id: string | null | undefined) => {
    const plane = id ? nodes[id as AnyNodeId] : undefined
    const pose = plane?.type === 'roof-segment' ? poses.pose(plane.id) : undefined
    if (plane?.type !== 'roof-segment' || !pose) return null
    const { position, axes } = pose
    return {
      plane: plane as RoofSegmentNode,
      turn: Math.atan2(-axes[0][2], axes[0][0]),
      out: ([x, , z]: Vec3): [number, number] => [
        position[0] + axes[0][0] * x + axes[2][0] * z,
        position[2] + axes[0][2] * x + axes[2][2] * z,
      ],
      into: (x: number, z: number): [number, number] => {
        const local = relativeSurfaceFrame(
          {
            position: [x, position[1], z],
            axes: [
              [1, 0, 0],
              [0, 1, 0],
              [0, 0, 1],
            ],
          },
          pose,
        ).position
        return [local[0], local[2]]
      },
    }
  }
  return {
    of,
    host: (dormer: DormerNode) => of(dormer.roofSegmentId ?? dormer.parentId),
    /** The plane over a point of the building. */
    over: (x: number, z: number) => {
      for (const node of Object.values(nodes)) {
        const candidate = node.type === 'roof-segment' ? of(node.id) : null
        if (!candidate) continue
        const [localX, localZ] = candidate.into(x, z)
        if (
          Math.abs(localX) <= candidate.plane.width / 2 &&
          Math.abs(localZ) <= candidate.plane.depth / 2
        )
          return candidate
      }
      return null
    },
  }
}

/** How far the roof reaches, for the ends of the position rows. */
function reach(dormer: DormerNode, context: Context) {
  const { of, host } = planes(context)
  const own = host(dormer)
  const roof = own?.plane.parentId ? context.sceneApi.get(own.plane.parentId as AnyNodeId) : null
  const planesOf = roof?.type === 'roof' ? roof.children.flatMap((id) => of(id) ?? []) : []
  return ([0, 1] as const).map((axis) => {
    const at = own?.out(dormer.position)[axis] ?? 0
    const ends = planesOf.map(({ plane, out }) => {
      const centre = out([0, 0, 0])[axis]
      const half = Math.hypot(plane.width, plane.depth) / 2
      return [centre - half, centre + half] as const
    })
    return ends.length
      ? { min: Math.min(...ends.map(([lo]) => lo)), max: Math.max(...ends.map(([, hi]) => hi)) }
      : { min: at - 20, max: at + 20 }
  })
}

const size = (
  key: string,
  label: ParamText,
  min: number,
  max: number,
): ParamField<ParamValues> => ({
  key,
  label,
  kind: 'number',
  unit: 'm',
  min,
  max,
  step: 0.05,
})

const dormerGroups = (dormer: DormerNode, context: Context): ParamGroup<ParamValues>[] => {
  const [alongX, alongZ] = reach(dormer, context)
  return [
    {
      label: 'Position',
      fields: [
        size('x', 'X', alongX!.min, alongX!.max),
        size('z', 'Z', alongZ!.min, alongZ!.max),
        {
          key: 'turn',
          kind: 'number',
          unit: 'rad',
          label: /* i18n */ {
            id: 'node.dormer.panelPositionSection.rotation',
            message: 'Rotation',
          },
          min: -Math.PI,
          max: Math.PI,
          step: Math.PI / 180,
        },
      ],
    },
    {
      label: 'Dimensions',
      fields: [
        size('width', /* i18n */ { id: 'node.dormer.panel.width', message: 'Width' }, 0.5, 1000),
        size('depth', /* i18n */ { id: 'node.dormer.panel.depth', message: 'Depth' }, 0.5, 1000),
        size(
          'height',
          /* i18n */ { id: 'node.dormer.panel.wallHeight', message: 'Wall Height' },
          0,
          1000,
        ),
        size(
          'roofHeight',
          dormer.roofType === 'shed'
            ? /* i18n */ { id: 'node.dormer.panel.pitchRise', message: 'Pitch Rise' }
            : /* i18n */ { id: 'node.dormer.panel.roofHeight', message: 'Roof Height' },
          0,
          3,
        ),
      ],
    },
    {
      label: 'Roof Type',
      fields: [
        {
          key: 'roofType',
          kind: 'preset',
          label: /* i18n */ { id: 'node.dormer.panel.roofType', message: 'Roof Type' },
          presets: Object.entries(ROOF_TYPES).map(([id, label]) => ({
            id,
            label,
            patch: { roofType: id },
          })),
        },
        ...(dormer.roofType === 'shed'
          ? [
              {
                key: 'shedHighSide',
                kind: 'enum',
                display: 'segmented',
                label: /* i18n */ {
                  id: 'node.dormer.panel.pitchDirection',
                  message: 'Pitch Direction',
                },
                options: Object.keys(HIGH_SIDES),
                optionLabels: HIGH_SIDES,
              } satisfies ParamField<ParamValues>,
            ]
          : []),
      ],
    },
  ]
}

const within = (angle: number) => Math.atan2(Math.sin(angle), Math.cos(angle))

/** A dormer at a point of a plane: one bound to its slope goes on being so, there. */
function placedOn(
  dormer: DormerNode,
  plane: RoofSegmentNode,
  position: Vec3,
  { sceneApi }: Context,
): Partial<DormerNode> {
  if (!dormer.surfaceBinding) return { position }
  const nodes = sceneApi.nodes()
  const get = (id: string) => nodes[id as AnyNodeId]
  const binding = surfaceBindingAt(dormer.surfaceBinding, plane, position, false, get)
  if (!binding) return { position, surfaceBinding: undefined }
  const pose = resolveNodeSurfacePose(dormer, binding, plane.id, nodes, dormer.surfaceRotation)
  return { position: pose.position, surfaceBinding: binding }
}

/** The stored fields of a row of the building's own; `land` moves the dormer to the plane it is over. */
function dormerPatch(
  dormer: DormerNode,
  patch: ParamValues,
  context: Context,
  land: boolean,
): Partial<DormerNode> | null {
  const [key, value] = Object.entries(patch)[0] ?? []
  let fields: Partial<DormerNode> | null
  if (key !== 'x' && key !== 'z' && key !== 'turn') {
    fields = patch as Partial<DormerNode>
  } else {
    const { host, over } = planes(context)
    const own = host(dormer)
    if (!own) return null
    if (key === 'turn') {
      fields = { rotation: within(Number(value) - own.turn) }
    } else {
      const [x, z] = own.out(dormer.position)
      const at = key === 'x' ? ([Number(value), z] as const) : ([x, Number(value)] as const)
      const next = land ? over(...at) : null
      if (next && next.plane.id !== own.plane.id) {
        // The height was over the plane it leaves: the new one sets its own.
        const [localX, localZ] = next.into(...at)
        fields = {
          roofSegmentId: next.plane.id,
          parentId: next.plane.id,
          ...placedOn(dormer, next.plane, [localX, 0, localZ], context),
          rotation: within(dormer.rotation + own.turn - next.turn),
        }
      } else {
        const [localX, localZ] = own.into(...at)
        fields = placedOn(dormer, own.plane, [localX, dormer.position[1], localZ], context)
      }
    }
  }
  const nodes = context.sceneApi.nodes()
  const candidate = { ...dormer, ...fields } as DormerNode
  const host = candidate.roofSegmentId ? nodes[candidate.roofSegmentId as AnyNodeId] : undefined
  if (
    (key === 'width' || key === 'depth' || key === 'height') &&
    host?.type === 'roof-segment' &&
    validateDormerPlacement(nodes, host, dormer).ok &&
    !validateDormerPlacement(nodes, host, candidate).ok
  ) {
    return null
  }
  return fields
}

const dormerTarget: ParametricTarget<DormerNode> = {
  groups: dormerGroups,
  value: (dormer, key, context) => {
    if (key !== 'x' && key !== 'z' && key !== 'turn') return dormer[key as keyof DormerNode]
    const own = planes(context).host(dormer)
    if (key === 'turn') return within(dormer.rotation + (own?.turn ?? 0))
    return own?.out(dormer.position)[key === 'x' ? 0 : 1] ?? 0
  },
  preview: (dormer, patch, context) => dormerPatch(dormer, patch, context, false),
  commit: (dormer, patch, context) => {
    const fields = dormerPatch(dormer, patch, context, true)
    if (!fields) return
    const { sceneApi } = context
    sceneApi.update(dormer.id, fields as Partial<AnyNode>)
    if (fields.roofSegmentId)
      for (const id of [dormer.roofSegmentId, fields.roofSegmentId, dormer.id])
        if (id) sceneApi.markDirty(id as AnyNodeId)
  },
}

export const dormerParametrics: ParametricDescriptor<DormerNode> = {
  titledByNode: true,
  target: dormerTarget,
  extractionGroups: ['Position', 'Dimensions', 'Roof Type'].map((label) => ({ label, fields: [] })),
  trailingSection: () => import('./windows-section'),
  groups: [
    {
      label: 'Dormer',
      fields: [
        { key: 'width', kind: 'number', unit: 'm', min: 0.5, max: 1000, step: 0.05 },
        { key: 'depth', kind: 'number', unit: 'm', min: 0.5, max: 1000, step: 0.05 },
        { key: 'height', kind: 'number', unit: 'm', min: 0, max: 1000, step: 0.05 },
      ],
    },
    {
      label: 'Dormer roof',
      fields: [
        {
          key: 'roofType',
          kind: 'enum',
          options: ['hip', 'gable', 'shed', 'gambrel', 'dutch', 'mansard', 'flat', 'conical'],
          display: 'select',
        },
        { key: 'roofHeight', kind: 'number', unit: 'm', min: 0, max: 2, step: 0.05 },
        {
          key: 'shedHighSide',
          kind: 'enum',
          options: ['back', 'front'],
          display: 'segmented',
          visibleIf: (n) => n.roofType === 'shed',
        },
      ],
    },
    {
      label: 'Hung wall',
      fields: [
        { key: 'wallSkirtHeight', kind: 'number', unit: 'm', min: 0.2, max: 1000, step: 0.05 },
        { key: 'flashing', kind: 'boolean' },
      ],
    },
  ],
}
