import {
  type ActionHandle,
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  analyzePortConnectivity,
  type CanonicalHandleDescriptor,
  type DuctFittingNode,
  type ExtentHandle,
  freedPortLinks,
  type HandleDragModifiers,
  type HandleEditPlan,
  type PipeFittingNode,
  type PortConnectivity,
  resolveConnectivityUpdates,
  type SceneApi,
  TUNING,
} from '@pascal-app/core'
import { isGridSnapActive, isMagneticSnapActive, jointsCannotFollow } from '@pascal-app/editor'
import { Euler, Quaternion, Vector3 } from 'three'
import { fittingLegLength } from '../duct-fitting/ports'
import { pipeFittingLegLength } from '../pipe-fitting/ports'
import { autoOffsetInvalidationUpdates } from './auto-offset-tag'
import { AXIS_VECTORS, type RotationAxis } from './fitting-rotation'

type Vec3 = [number, number, number]
type Nodes = Readonly<Record<string, AnyNode>>
type FittingNode = DuctFittingNode | PipeFittingNode

const UP = new Vector3(0, 1, 0)
const LATCH_GROUP = 'fitting'

function quatOf(rotation: readonly [number, number, number]): Quaternion {
  return new Quaternion().setFromEuler(new Euler(rotation[0], rotation[1], rotation[2]))
}

function worldToLocalVec(
  world: Vector3,
  rotation: readonly [number, number, number],
): [number, number, number] {
  const local = world.clone().applyQuaternion(quatOf(rotation).invert())
  return [local.x, local.y, local.z]
}

function worldToLocalQuat(
  worldQuat: Quaternion,
  rotation: readonly [number, number, number],
): [number, number, number] {
  const local = quatOf(rotation).invert().multiply(worldQuat)
  const e = new Euler().setFromQuaternion(local)
  return [e.x, e.y, e.z]
}

function snapToStep(value: number, step: number): number {
  return step > 0 ? Math.round(value / step) * step : value
}

function createFittingAxisAndRotateHandles<N extends FittingNode>(
  node: N,
  config: {
    extent: (n: N) => number
    arrowGap: number
    minY?: number
    invalidationUpdates?: (
      nodes: Nodes,
      id: AnyNodeId,
    ) => { id: AnyNodeId; data: Partial<AnyNode> }[]
  },
): CanonicalHandleDescriptor<N>[] {
  const base = config.extent(node) + config.arrowGap

  let connectivityCache: { nodes: Nodes; connectivity: PortConnectivity } | null = null
  const readConnectivity = (current: N, nodes: Nodes): PortConnectivity => {
    if (connectivityCache?.nodes !== nodes) {
      connectivityCache = { nodes, connectivity: analyzePortConnectivity(current, nodes) }
    }
    return connectivityCache.connectivity
  }

  const latchCube: ActionHandle<N> = {
    kind: 'action',
    group: LATCH_GROUP,
    planProjection: 'omit',
    placement: { position: () => [0, 0, 0] },
  }

  const axisSpecs: {
    axis: RotationAxis
    index: 0 | 1 | 2
    sign: 1 | -1
    cursor: 'grab' | 'ns-resize'
  }[] = [
    { axis: 'x', index: 0, sign: 1, cursor: 'grab' },
    { axis: 'x', index: 0, sign: -1, cursor: 'grab' },
    { axis: 'z', index: 2, sign: 1, cursor: 'grab' },
    { axis: 'z', index: 2, sign: -1, cursor: 'grab' },
    { axis: 'y', index: 1, sign: 1, cursor: 'ns-resize' },
    { axis: 'y', index: 1, sign: -1, cursor: 'ns-resize' },
  ]

  // What is joined comes along, moved or turned; Alt lets go of it.
  let planned: { nodes: Nodes; key: string; edit: HandleEditPlan } | null = null
  const plan = (
    initial: N,
    patch: Partial<N>,
    scene: SceneApi,
    modifiers?: HandleDragModifiers,
  ): HandleEditPlan => {
    const nodes = scene.nodes()
    const detached = !!modifiers?.altKey
    const key = JSON.stringify([patch, detached])
    if (planned?.nodes === nodes && planned.key === key) return planned.edit
    const own = { id: initial.id as AnyNodeId, data: patch as Partial<AnyNode> }
    const followers = detached
      ? []
      : resolveConnectivityUpdates(readConnectivity(initial, nodes), {
          ...initial,
          ...patch,
        } as AnyNode)?.filter(({ id }) => nodes[id])
    const updates = detached
      ? freedPortLinks(initial, (id) => nodes[id], own.data)
      : [own, ...(followers ?? [])]
    const freed = config.invalidationUpdates?.(nodes, own.id) ?? []
    const edit: HandleEditPlan = {
      changes: { create: [], update: followers ? [...updates, ...freed] : [], delete: [] },
      writes: [own, ...(followers ?? [])].map(({ id, data }) => [id, data] as const),
      drafts: [],
      reason: followers ? null : jointsCannotFollow(),
      refused: !followers,
    }
    planned = { nodes, key, edit }
    return edit
  }

  const moveHandles: ExtentHandle<N>[] = axisSpecs.map(({ axis, index, sign, cursor }) => {
    return {
      kind: 'extent',
      axis,
      anchor: 'min',
      direction: sign,
      field: `position.${axis}.${sign > 0 ? 'pos' : 'neg'}`,
      latchGroup: LATCH_GROUP,
      planProjection: 'omit',
      gridSnap: true,
      cursor,
      ...(axis === 'y' && config.minY !== undefined ? { min: config.minY } : {}),
      dragAxis: (n) => worldToLocalVec(AXIS_VECTORS[axis].clone().multiplyScalar(sign), n.rotation),
      placement: {
        position: (n) => {
          const offset = AXIS_VECTORS[axis]
            .clone()
            .multiplyScalar(sign * (config.extent(n) + config.arrowGap))
          return worldToLocalVec(offset, n.rotation)
        },
        rotation: (n) => worldToLocalQuat(new Quaternion(), n.rotation),
      },
      currentValue: (n) => n.position[index] * sign,
      apply: (initial, nextSigned) => {
        const pos: Vec3 = [...initial.position]
        pos[index] = nextSigned * sign
        return { position: pos } as Partial<N>
      },
      plan,
    }
  })

  const d = base * Math.SQRT1_2
  const rotateHandles: AngleHandle<N>[] = (['x', 'y', 'z'] as RotationAxis[]).map((axis) => {
    const worldArcQuat = new Quaternion().setFromUnitVectors(UP, AXIS_VECTORS[axis])
    if (axis === 'z') {
      worldArcQuat.premultiply(new Quaternion().setFromAxisAngle(AXIS_VECTORS.z, Math.PI / 4))
    } else if (axis === 'x') {
      worldArcQuat.premultiply(
        new Quaternion().setFromAxisAngle(AXIS_VECTORS.x, (-145 * Math.PI) / 180),
      )
    } else {
      worldArcQuat.premultiply(
        new Quaternion().setFromAxisAngle(AXIS_VECTORS.y, (-45 * Math.PI) / 180),
      )
    }
    const worldOffset =
      axis === 'x'
        ? new Vector3(0, d, d)
        : axis === 'y'
          ? new Vector3(d, 0, d)
          : new Vector3(d, d, 0)

    return {
      kind: 'angle',
      axis: 'angular',
      shape: 'rotate',
      step: TUNING.turn.key,
      field: `rotation.${axis}`,
      latchGroup: LATCH_GROUP,
      planProjection: 'omit',
      rotationAxis: (n) => worldToLocalVec(AXIS_VECTORS[axis], n.rotation),
      rotationCenter: () => [0, 0, 0],
      placement: {
        position: (n) => worldToLocalVec(worldOffset, n.rotation),
        rotation: (n) => worldToLocalQuat(worldArcQuat, n.rotation),
      },
      apply: (initial, delta) => {
        const turn = new Quaternion().setFromAxisAngle(AXIS_VECTORS[axis], delta)
        const euler = new Euler().setFromQuaternion(turn.multiply(quatOf(initial.rotation)))
        return { rotation: [euler.x, euler.y, euler.z] } as Partial<N>
      },
      // Alt only frees the angle here.
      plan: (initial, patch, scene) => plan(initial, patch, scene),
    }
  })

  return [latchCube, ...moveHandles, ...rotateHandles]
}

function canResizeDuctProfile(node: DuctFittingNode): boolean {
  return (
    node.fittingType === 'transition' || (node.fittingType !== 'reducer' && node.shape !== 'round')
  )
}

function ductFittingExtent(node: DuctFittingNode): number {
  return Math.max(fittingLegLength(node.diameter), fittingLegLength(node.diameter2))
}

function pipeFittingExtent(node: PipeFittingNode): number {
  return Math.max(pipeFittingLegLength(node.diameter), pipeFittingLegLength(node.diameter2))
}

export function ductFittingHandles(
  fitting: DuctFittingNode,
): CanonicalHandleDescriptor<DuctFittingNode>[] {
  const handles = createFittingAxisAndRotateHandles(fitting, {
    extent: ductFittingExtent,
    arrowGap: 0.14,
    minY: 0,
    invalidationUpdates: autoOffsetInvalidationUpdates,
  })
  if (!canResizeDuctProfile(fitting)) return handles

  const stepM = 0.0254
  const resizeSpecs: {
    field: 'width' | 'height'
    axis: 'y' | 'z'
    localVec: Vec3
    min: number
    max: number
    cursor: 'ns-resize' | 'ew-resize'
  }[] = [
    {
      field: 'height',
      axis: 'y',
      localVec: [0, 1, 0],
      min: 3 * 0.0254,
      max: 40 * 0.0254,
      cursor: 'ns-resize',
    },
    {
      field: 'width',
      axis: 'z',
      localVec: [0, 0, 1],
      min: 4 * 0.0254,
      max: 60 * 0.0254,
      cursor: 'ew-resize',
    },
  ]

  const resizeHandles: ExtentHandle<DuctFittingNode>[] = resizeSpecs.map(
    ({ field, axis, localVec, min, max, cursor }) => ({
      kind: 'extent',
      axis,
      anchor: 'center',
      field,
      planProjection: 'omit',
      min,
      max,
      cursor,
      dragAxis: () => localVec,
      currentValue: (n) => n[field],
      apply: (_initial, raw, _scene, modifiers) => {
        const snapped = !modifiers?.altKey && (isGridSnapActive() || isMagneticSnapActive())
        const value = Math.min(max, Math.max(min, snapped ? snapToStep(raw, stepM) : raw))
        return { [field]: value } as Partial<DuctFittingNode>
      },
      placement: {
        position: (n) => {
          const offset = ductFittingExtent(n) + 0.18
          return [localVec[0] * offset, localVec[1] * offset, localVec[2] * offset]
        },
      },
    }),
  )

  return [...handles, ...resizeHandles]
}

export function pipeFittingHandles(
  fitting: PipeFittingNode,
): CanonicalHandleDescriptor<PipeFittingNode>[] {
  const handles = createFittingAxisAndRotateHandles(fitting, {
    extent: pipeFittingExtent,
    arrowGap: 0.34,
  })

  const stepM = 0.25 * 0.0254
  const min = 1.25 * 0.0254
  const max = 8 * 0.0254
  const specs: {
    field: 'diameter' | 'diameter2'
    axis: 'y' | 'z'
    localVec: Vec3
    cursor: 'ns-resize' | 'ew-resize'
  }[] = [
    { field: 'diameter', axis: 'y', localVec: [0, 1, 0], cursor: 'ns-resize' },
    ...(fitting.fittingType === 'elbow'
      ? []
      : [
          {
            field: 'diameter2' as const,
            axis: 'z' as const,
            localVec: [0, 0, 1] as Vec3,
            cursor: 'ew-resize' as const,
          },
        ]),
  ]

  const resizeHandles: ExtentHandle<PipeFittingNode>[] = specs.map(
    ({ field, axis, localVec, cursor }) => ({
      kind: 'extent',
      axis,
      anchor: 'center',
      field,
      planProjection: 'omit',
      min,
      max,
      cursor,
      dragAxis: () => localVec,
      currentValue: (n) => n[field],
      apply: (initial, raw, _scene, modifiers) => {
        const snapped = !modifiers?.altKey && (isGridSnapActive() || isMagneticSnapActive())
        const value = Math.min(max, Math.max(min, snapped ? snapToStep(raw, stepM) : raw))
        if (field === 'diameter' && initial.fittingType === 'elbow') {
          return { diameter: value, diameter2: value }
        }
        return { [field]: value } as Partial<PipeFittingNode>
      },
      placement: {
        position: (n) => {
          const offset = pipeFittingExtent(n) + 0.3
          return [localVec[0] * offset, localVec[1] * offset, localVec[2] * offset]
        },
      },
    }),
  )

  return [...handles, ...resizeHandles]
}
