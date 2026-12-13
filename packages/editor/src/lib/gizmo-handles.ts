import {
  type AngleHandle,
  type AnyNode,
  type CanonicalHandleDescriptor,
  isMoveLocked,
  nodeRegistry,
  type PointHandle,
  useScene,
} from '@pascal-app/core'
import { canDirectMoveNode } from './direct-manipulation'
import { isFreeRotatable, nodeYaw, ownsRotationKey, rotationPivot, yawPatch } from './node-rotation'

const DEFAULT_FOOTPRINT = 0.6
const MOVE_FRONT_OFFSET = 0.35
const ROTATE_CORNER_OFFSET = 0.32
const ROTATE_RING_OFFSET = 0.04
const HANDLE_LIFT = 0.02

function isYawRotate(descriptor: CanonicalHandleDescriptor): boolean {
  return (
    descriptor.kind === 'angle' &&
    descriptor.shape === 'rotate' &&
    descriptor.rotationPlane !== 'node-normal'
  )
}

/** A move grip: a point, or a kind's move-cross action. */
export function isMoveHandle(descriptor: CanonicalHandleDescriptor): boolean {
  return (
    descriptor.kind === 'point' ||
    (descriptor.kind === 'action' && descriptor.shape === 'move-cross')
  )
}

/** The node's footprint in its own frame: the kind's drag bounds, else a small default box. */
function footprint(node: AnyNode) {
  const bounds = nodeRegistry
    .get(node.type)
    ?.capabilities?.dragBounds?.(node, useScene.getState().nodes)
  const alignment = nodeRegistry
    .get(node.type)
    ?.capabilities?.alignmentFootprint?.(node, useScene.getState().nodes)
  const size =
    bounds?.size ??
    (alignment?.shape === 'box'
      ? alignment.dimensions
      : [DEFAULT_FOOTPRINT, DEFAULT_FOOTPRINT, DEFAULT_FOOTPRINT])
  const center = bounds?.center ?? [0, size[1] / 2, 0]
  return { size, center }
}

/** The gizmo's move point: a press hands the node to its registry mover, in either view. */
function gizmoMove(): PointHandle<AnyNode> {
  return {
    kind: 'point',
    mover: true,
    placement: {
      position: (node) => {
        const { size, center } = footprint(node)
        return [center[0], HANDLE_LIFT, center[2] + size[2] / 2 + MOVE_FRONT_OFFSET]
      },
    },
    apply: () => ({}),
  }
}

/** The pivot in the node's own frame, for the drag's bearing. */
function localPivot(node: AnyNode, pivot: readonly [number, number] | null) {
  const position = (node as { position?: unknown }).position
  const yaw = nodeYaw(node) ?? 0
  if (!pivot || !Array.isArray(position)) return null
  const dx = pivot[0] - position[0]
  const dz = pivot[1] - position[2]
  // Inverse of the yaw rotation (see `yawPatch`).
  return [
    dx * Math.cos(yaw) - dz * Math.sin(yaw),
    0,
    dx * Math.sin(yaw) + dz * Math.cos(yaw),
  ] as const
}

/** The gizmo's rotate handle: a yaw sweep about the node origin (or the kind's declared pivot). */
function gizmoRotate(): AngleHandle<AnyNode> {
  // Read once, when a drag first asks (a drag holds this descriptor from its
  // start), from authored state; never per preview frame, never stale.
  let pivot: readonly [number, number] | null | undefined
  const pivotOf = (node: AnyNode) => {
    if (pivot === undefined) pivot = rotationPivot(node, useScene.getState().nodes)
    return pivot
  }
  return {
    kind: 'angle',
    axis: 'angular',
    shape: 'rotate',
    apply: (initial, delta) => yawPatch(initial, (nodeYaw(initial) ?? 0) - delta, pivotOf(initial)),
    rotationCenter: (node) => localPivot(node, pivotOf(node)) ?? [0, 0, 0],
    placement: {
      position: (node) => {
        const { size, center } = footprint(node)
        return [center[0] + size[0] / 2, center[1], center[2] + size[2] / 2 + ROTATE_CORNER_OFFSET]
      },
      rotationY: () => -Math.PI / 4,
    },
    decoration: {
      kind: 'ring',
      radius: (node) => {
        const { size } = footprint(node)
        return Math.hypot(size[0] / 2, size[2] / 2) + ROTATE_RING_OFFSET
      },
      center: (node) => {
        const { center } = footprint(node)
        return [center[0], 0, center[2]]
      },
      y: (node) => footprint(node).center[1],
    },
  }
}

/**
 * The move and rotate gizmo: every selected node that has a mover gets a move
 * point and, when it turns freely, a rotate handle, in 2D and 3D (positioned
 * kinds only). A kind's own move or rotate handle stands in for the
 * framework's. A node whose R is its own verb (flip, open) shows no yaw rotate
 * handle at all.
 */
export function withGizmoHandles(
  node: AnyNode,
  declared: readonly CanonicalHandleDescriptor[],
): CanonicalHandleDescriptor[] {
  // A flip or open verb on R excludes every yaw rotate handle, declared ones
  // included; a kind that stores its yaw elsewhere keeps the handles it declares.
  const verb = ownsRotationKey(node)
  const handles = declared.filter((descriptor) => !verb || !isYawRotate(descriptor))
  const free = isFreeRotatable(node)
  const family = nodeRegistry.get(node.type)?.placement?.family
  const drawing =
    family === 'draw-area' ||
    family === 'draw-along-path' ||
    (family === 'place-on-surface' && !!nodeRegistry.get(node.type)?.placement?.position)
  if (drawing && canDirectMoveNode(node) && !isMoveLocked(node)) {
    const value = node as unknown as {
      outline?: number[][]
      center?: number[]
      polygon?: number[][]
      path?: number[][]
      start?: number[]
      end?: number[]
    }
    const points =
      value.polygon ??
      value.path ??
      value.outline ??
      (value.center ? [value.center] : [value.start!, value.end!])
    const center = points.reduce(
      (p, q) => [p[0]! + q[0]! / points.length, p[1]! + q[q.length - 1]! / points.length],
      [0, 0],
    )
    handles.push({
      ...gizmoMove(),
      placement: { position: () => [center[0]!, HANDLE_LIFT, center[1]!] },
    })
    return handles
  }
  if (
    !Array.isArray((node as { position?: unknown }).position) ||
    !canDirectMoveNode(node) ||
    isMoveLocked(node)
  ) {
    // A host can own translation while leaving the child's yaw editable.
    if (free && isMoveLocked(node) && !handles.some(isYawRotate))
      handles.push(gizmoRotate() as CanonicalHandleDescriptor)
    return handles
  }
  if (!handles.some(isMoveHandle)) handles.push(gizmoMove() as CanonicalHandleDescriptor)
  if (free && !handles.some(isYawRotate)) handles.push(gizmoRotate() as CanonicalHandleDescriptor)
  return handles
}
