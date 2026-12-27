import {
  type AnyNode,
  type AnyNodeId,
  type CanonicalHandleDescriptor,
  createSceneApi,
  findLevelAncestorId,
  type HandleDragModifiers,
  type PlanHandleProjection,
  projectHandleToPlan,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import { type Frame, nodeLevelFrame } from '@pascal-app/core/procedural-items'
import { Matrix3, Matrix4, Vector3 } from 'three'
import {
  createAngleDrag,
  createAngleSweep,
  createExtentDrag,
  createPointDrag,
  type DraggedOutline,
  type ShownPlan,
  wallSizePlan,
} from '../../components/editor/handles/descriptor-drag'
import { runHandleGesture } from '../../components/editor/handles/handle-gesture'
import useInteractionScope from '../../store/use-interaction-scope'
import { VIEW_2D } from '../../store/view-layout'
import { RESIZE_HANDLE_DRAG_LABEL, ROTATE_HANDLE_DRAG_LABEL } from '../contextual-help'
import { scopeMatcher } from '../gesture-lifecycle'
import { isWholeMove } from '../gizmo-handles'
import { handleFrameNodes } from '../handle-frame'
import type { RunningGesture } from '../run-gesture'

export type PlanPoint = readonly [number, number]
export type PlanHandleInput = { planPoint: PlanPoint; modifiers: HandleDragModifiers }

const planFrameCaches = new WeakMap<object, Map<string, Frame>>()

function frameMatrix(frame: Frame): Matrix4 {
  const [x, y, z] = frame.axes
  const p = frame.position
  return new Matrix4().set(
    x[0],
    y[0],
    z[0],
    p[0],
    x[1],
    y[1],
    z[1],
    p[1],
    x[2],
    y[2],
    z[2],
    p[2],
    0,
    0,
    0,
    1,
  )
}

/**
 * Node and parent frames in the plan's frame (the level's), plan-only: heights
 * that need the scene are skipped and each host resolves once per view (a view
 * lives for one revision of the scene and its previews).
 */
export function planHandleFrames(
  node: AnyNode,
  levelId: string | null | undefined,
  nodes: Readonly<Record<AnyNodeId, AnyNode>> = handleFrameNodes(),
): { node: Matrix4; parent: Matrix4 } {
  let cache = planFrameCaches.get(nodes)
  if (!cache) {
    cache = new Map()
    planFrameCaches.set(nodes, cache)
  }
  const options = { planOnly: true, cache }
  const frame = (id: string) => frameMatrix(nodeLevelFrame(id, nodes, new Set(), options))
  // What stands on no level, but on the building or its site, comes in the site's frame.
  const building =
    levelId && !findLevelAncestorId(node.id, nodes) && nodes[levelId as AnyNodeId]?.parentId
  const toPlan = building ? frame(building).invert() : new Matrix4()
  return {
    node: frame(node.id).premultiply(toPlan),
    parent: node.parentId ? frame(node.parentId).premultiply(toPlan) : toPlan,
  }
}

type ProjectionFrame = Parameters<typeof projectHandleToPlan>[3]

function frameOf(matrix: Matrix4): ProjectionFrame {
  const e = matrix.elements
  return {
    position: [e[12]!, e[13]!, e[14]!],
    axes: [
      [e[0]!, e[1]!, e[2]!],
      [e[4]!, e[5]!, e[6]!],
      [e[8]!, e[9]!, e[10]!],
    ],
  } as ProjectionFrame
}

/** Where a descriptor draws in plan, and whether it projects at all. */
export function projectPlanHandle(
  descriptor: CanonicalHandleDescriptor,
  node: AnyNode,
  scene: SceneApi,
  nodeToPlan: Matrix4,
): PlanHandleProjection {
  return projectHandleToPlan(descriptor, node, scene, frameOf(nodeToPlan))
}

/** Plan point of a node-local point. */
export function planPointOf(
  local: readonly [number, number, number],
  nodeToPlan: Matrix4,
): [number, number] {
  const p = new Vector3(local[0], local[1], local[2]).applyMatrix4(nodeToPlan)
  return [p.x, p.z]
}

/** The pivot an angle handle sweeps about, in plan. */
export function planAnglePivot(
  descriptor: Extract<CanonicalHandleDescriptor, { kind: 'angle' }>,
  node: AnyNode,
  scene: SceneApi,
  nodeToPlan: Matrix4,
): [number, number] {
  return planPointOf(descriptor.rotationCenter?.(node, scene) ?? [0, 0, 0], nodeToPlan)
}

const bearing = (pivot: PlanPoint, point: PlanPoint) =>
  Math.atan2(point[1] - pivot[1], point[0] - pivot[0])

/**
 * Start a plan drag on one descriptor. Each kind turns the plan pointer into
 * the same input the 3D rig derives from its ray (travel along the extent's
 * axis, sweep about the angle's pivot, travel in the point's parent frame),
 * then runs the shared descriptor drag through the shared handle runner.
 * Null for handles that do not drag (actions, the gizmo's mover point).
 */
export function startPlanHandleDrag({
  descriptor,
  nodeId,
  levelId,
  planPoint,
  modifiers,
  onEnd,
}: {
  descriptor: CanonicalHandleDescriptor
  nodeId: AnyNodeId
  levelId: string | null | undefined
  planPoint: PlanPoint
  modifiers: HandleDragModifiers
  onEnd?: () => void
}): RunningGesture<PlanHandleInput> | null {
  const sceneApi = createSceneApi(useScene)
  const initialNode = sceneApi.get(nodeId) as AnyNode | undefined
  if (!initialNode) return null
  const frames = planHandleFrames(initialNode, levelId)
  let move: (input: PlanHandleInput) => Partial<AnyNode> | null
  let overrideId: AnyNodeId
  let commit: ((patch: Partial<AnyNode>) => void) | undefined
  let related: (() => ReadonlyArray<readonly [AnyNodeId, Partial<AnyNode>]>) | undefined
  let plan: (() => ShownPlan | null) | undefined
  let outline: DraggedOutline | undefined
  let label = RESIZE_HANDLE_DRAG_LABEL

  if (descriptor.kind === 'extent') {
    const local = new Vector3(
      ...(descriptor.dragAxis?.(initialNode, sceneApi) ??
        (descriptor.axis === 'x' ? [1, 0, 0] : descriptor.axis === 'y' ? [0, 1, 0] : [0, 0, 1])),
    ).normalize()
    const along = local.applyMatrix3(new Matrix3().setFromMatrix4(frames.node))
    const scale = Math.hypot(along.x, along.z)
    if (scale < 1e-6) return null
    const axis: PlanPoint = [along.x / scale, along.z / scale]
    const drag = createExtentDrag({ descriptor, initialNode, nodeId, sceneApi, modifiers })
    const size = wallSizePlan(initialNode, sceneApi)
    // A top-down ray meets the axis where its plan travel, over the axis's plan length, lands.
    move = ({ planPoint: p, modifiers: m }) => {
      const travel = ((p[0] - planPoint[0]) * axis[0] + (p[1] - planPoint[1]) * axis[1]) / scale
      const patch = drag.move(drag.initialValue + travel * drag.factorFor(m), m)
      if (patch) size?.show(patch, 0)
      return patch
    }
    overrideId = drag.overrideId
    commit = drag.commit
    related = size?.related ?? drag.related
    plan = size?.plan ?? drag.plan
  } else if (descriptor.kind === 'angle') {
    if (descriptor.rotationPlane === 'node-normal') return null
    const pivot = planAnglePivot(descriptor, initialNode, sceneApi, frames.node)
    const sweep = createAngleSweep(descriptor, bearing(pivot, planPoint))
    const drag = createAngleDrag({ descriptor, initialNode, nodeId, sceneApi })
    move = ({ planPoint: p, modifiers: m }) => drag.move(sweep(bearing(pivot, p)), m)
    overrideId = drag.overrideId
    commit = drag.commit
    related = drag.related
    plan = drag.plan
    if (descriptor.shape === 'rotate') label = ROTATE_HANDLE_DRAG_LABEL
  } else if (descriptor.kind === 'point') {
    if (descriptor.mover || descriptor.plane === 'node-normal') return null
    const planToParent = frames.parent.clone().invert()
    const toParent = new Matrix3().setFromMatrix4(planToParent)
    const position = (initialNode as { position?: unknown }).position
    const handle = new Vector3(...descriptor.placement.position(initialNode, sceneApi))
      .applyMatrix4(frames.node)
      .applyMatrix4(planToParent)
    const start: [number, number, number] = Array.isArray(position)
      ? [position[0], position[1], position[2]]
      : [handle.x, handle.y, handle.z]
    const drag = createPointDrag({ descriptor, initialNode, nodeId, sceneApi, start })
    move = ({ planPoint: p, modifiers: m }) => {
      const delta = new Vector3(p[0] - planPoint[0], 0, p[1] - planPoint[1]).applyMatrix3(toParent)
      return drag.move([delta.x, delta.y, delta.z], { ...m, inPlan: true })
    }
    overrideId = drag.overrideId
    commit = drag.commit
    related = drag.related
    plan = drag.plan
    outline = drag.outline
  } else {
    return null
  }

  const scope = {
    kind: 'handle-drag',
    nodeId,
    handle: label,
    directional: descriptor.kind === 'point' && !!descriptor.endpoint,
    whole: isWholeMove(descriptor),
  } as const
  useInteractionScope.getState().begin(scope)
  const gesture = runHandleGesture<PlanHandleInput>(
    { move, commit, overrideId, related, plan, outline },
    {
      nodeId,
      view: VIEW_2D,
      ownsScope: scopeMatcher(scope),
      stale: () => !useScene.getState().nodes[nodeId],
      onEnd: () => {
        useInteractionScope.getState().endIf((s) => s.kind === 'handle-drag' && s.nodeId === nodeId)
        onEnd?.()
      },
    },
  )
  if (descriptor.kind === 'point' && descriptor.role === 'add')
    gesture.preview({ planPoint, modifiers })
  return gesture
}
