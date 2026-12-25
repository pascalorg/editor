import {
  type AngleHandle,
  type AnyNode,
  type CanonicalHandleDescriptor,
  createSceneApi,
  isMoveLocked,
  nodeRegistry,
  type PointHandle,
  useScene,
} from '@pascal-app/core'
import { canDirectMoveNode } from './direct-manipulation'
import { drawnPoints } from './drawing-translation'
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

/**
 * The grip a kind declares for moving the whole node (a roof's, which catches the walls under it).
 * Move, a body drag and the grip then share its rules and its commit. Its patch holds the node's
 * turn too, which R and T change while it is carried.
 */
export function ownMoveHandle(node: AnyNode): PointHandle<AnyNode> | null {
  const { handles } = nodeRegistry.forNode(node) ?? {}
  const declared = (
    typeof handles === 'function'
      ? handles(node as never, createSceneApi(useScene))
      : (handles ?? [])
  ) as CanonicalHandleDescriptor[]
  return (declared.find(isWholeMove) ?? null) as PointHandle<AnyNode> | null
}

/** A grip that moves the whole node by the kind's own rules. */
export function isWholeMove(handle: CanonicalHandleDescriptor): boolean {
  return (
    handle.kind === 'point' &&
    (!!handle.commit || !!handle.plan) &&
    !(handle.mover || handle.list || handle.endpoint || handle.field || handle.target)
  )
}

/** Whether Move carries the node by what it stores (an outline, a run) or by its own grip. */
export function movesAsDrawing(node: AnyNode): boolean {
  const definition = nodeRegistry.forNode(node)
  const family = definition?.placement?.family
  return (
    family === 'draw-area' ||
    family === 'draw-along-path' ||
    (!!definition?.capabilities.movable &&
      (!!definition.capabilities.floorplanLevelContainer || !!ownMoveHandle(node)))
  )
}

/** The node's footprint in its own frame: the kind's drag bounds, else a small default box. */
function footprint(node: AnyNode) {
  const bounds = nodeRegistry
    .forNode(node)
    ?.capabilities?.dragBounds?.(node, useScene.getState().nodes)
  const alignment = nodeRegistry
    .forNode(node)
    ?.capabilities?.alignmentFootprint?.(node, useScene.getState().nodes)
  const known = bounds?.size ?? (alignment?.shape === 'box' ? alignment.dimensions : null)
  const size = known ?? [DEFAULT_FOOTPRINT, DEFAULT_FOOTPRINT, DEFAULT_FOOTPRINT]
  const center = bounds?.center ?? [0, size[1] / 2, 0]
  return { size, center, bounds, known }
}

/**
 * Where its mover can take the node, as its placement declares it: over the floor or the slope it
 * lies on, over the face of the wall it is on, or along one line (the foot of its wall or fence, a
 * ridge, an eave).
 */
function moverTravel(node: AnyNode): Pick<PointHandle<AnyNode>, 'plane' | 'axis'> {
  const placement = nodeRegistry.forNode(node)?.placement
  if (placement?.family === 'hosted-opening') {
    const { hosts, vertical } = placement.options
    return {
      // An opening in a wall or a fence stands; one that only a roof takes lies in the slope.
      plane: hosts.some((host) => host !== 'roof') ? 'node-normal' : 'horizontal',
      ...(vertical === 'bottom' && { axis: 'x' as const }),
    }
  }
  if (placement?.family !== 'place-on-surface') return {}
  const { snapTo } = placement.options
  if (snapTo?.length && snapTo.every((line) => line === 'ridge' || line === 'eave'))
    return { axis: 'x' }
  return placement.surface?.(node as never) === 'wall' ? { plane: 'node-normal' } : {}
}

/** The gizmo's move point: a press hands the node to its registry mover, in either view. */
function gizmoMove(travel: ReturnType<typeof moverTravel> = {}): PointHandle<AnyNode> {
  return {
    kind: 'point',
    mover: true,
    ...travel,
    placement: {
      position: (node) => {
        const { size, center, bounds, known } = footprint(node)
        // On a face: before the middle of it, not before the foot of a thing on the floor.
        if (travel.plane === 'node-normal')
          return [
            center[0],
            bounds ? center[1] : HANDLE_LIFT,
            center[2] + (known ? size[2] / 2 : 0) + MOVE_FRONT_OFFSET,
          ]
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
  const travel = moverTravel(node)
  const handles = declared
    .filter((descriptor) => !verb || !isYawRotate(descriptor))
    .map((descriptor) =>
      descriptor.kind === 'point' && descriptor.mover ? { ...travel, ...descriptor } : descriptor,
    )
  const free = isFreeRotatable(node)
  const family = nodeRegistry.forNode(node)?.placement?.family
  const drawing =
    family === 'draw-area' ||
    family === 'draw-along-path' ||
    (family === 'place-on-surface' && !!nodeRegistry.forNode(node)?.placement?.position)
  // How a kind is drawn does not say what it stores: a drawn roof keeps a place, like any
  // positioned kind.
  const points = drawing ? drawnPoints(node) : null
  if (points && canDirectMoveNode(node) && !isMoveLocked(node)) {
    if (handles.some(isWholeMove)) return handles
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
  if (!handles.some(isMoveHandle)) handles.push(gizmoMove(travel) as CanonicalHandleDescriptor)
  if (free && !handles.some(isYawRotate)) handles.push(gizmoRotate() as CanonicalHandleDescriptor)
  return handles
}
