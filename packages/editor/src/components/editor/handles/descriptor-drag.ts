import {
  type AngleHandle,
  type AnyNode,
  type AnyNodeId,
  createAngleAccumulator,
  DEFAULT_ANGLE_STEP,
  type ExtentHandle,
  type HandleDragModifiers,
  type PointHandle,
  type SceneApi,
} from '@pascal-app/core'
import useEditor, {
  isAngleSnapActive,
  isGridSnapActive,
  isMagneticSnapActive,
} from '../../../store/use-editor'
import { alignExtent } from './extent-alignment'
import {
  createLinearResizeDragBinding,
  linearResizeFactor,
  type RelatedPreview,
} from './linear-resize-drag'
import { resolveResizeSnapValue } from './resize-snap'

/**
 * View-neutral handle drags. The 3D rig and the floor-plan layer turn a pointer
 * into one scalar or vector input; everything after that (snaps, bounds, the
 * descriptor's patch, its commit hook) is decided here, once, for both views.
 */
export type DescriptorDrag<I> = {
  /** The node the preview and commit land on (`target` redirect, or the node). */
  overrideId: AnyNodeId
  move(input: I, modifiers: HandleDragModifiers): Partial<AnyNode> | null
  prepareCommit?: (patch: Partial<AnyNode>) => (() => void) | null
  commit?: (patch: Partial<AnyNode>) => void
  /** Previews of related nodes the last move asked for (an extent's `previewOverrides`). */
  related?: () => RelatedPreview
}

type Bound<N> = number | ((node: N, sceneApi: SceneApi) => number) | undefined

export function resolveHandleBound<N>(
  bound: Bound<N>,
  fallback: number,
  node: N,
  sceneApi: SceneApi,
): number {
  if (bound === undefined) return fallback
  return typeof bound === 'function' ? bound(node, sceneApi) : bound
}

export type ExtentDrag = DescriptorDrag<number> & {
  initialValue: number
  /** Pointer travel along the axis, in the node's local units, grows the value by this factor. */
  factor: number
  min: number
  max: number
  /** Snap (grid, magnetic, connection; Alt skips the optional ones) and clamp one raw value. */
  value(raw: number, modifiers: HandleDragModifiers, fallback: number): number
  /** The descriptor's patch for an already resolved value. */
  patch(value: number, modifiers: HandleDragModifiers): Partial<AnyNode>
}

/** Extent drags take the raw scalar: initial value + travel × anchor factor. */
export function createExtentDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
  modifiers,
}: {
  descriptor: ExtentHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
  modifiers: HandleDragModifiers
}): ExtentDrag {
  const binding = createLinearResizeDragBinding({
    descriptor,
    initialNode,
    nodeId,
    sceneApi,
    initialModifiers: modifiers,
  })
  const min = resolveHandleBound(descriptor.min, Number.NEGATIVE_INFINITY, initialNode, sceneApi)
  const max = resolveHandleBound(descriptor.max, Number.POSITIVE_INFINITY, initialNode, sceneApi)
  const value = (raw: number, mods: HandleDragModifiers, fallback: number) => {
    const snapped = resolveResizeSnapValue({
      rawValue: raw,
      fallbackValue: fallback,
      gridSnapEnabled: descriptor.gridSnap === true,
      gridSnapActive: isGridSnapActive() && !mods.altKey,
      gridSnapStep: useEditor.getState().gridSnapStep,
      magneticSnapActive: isMagneticSnapActive() && !mods.altKey,
      magneticSnap: descriptor.magneticSnap
        ? (v) => descriptor.magneticSnap?.(initialNode, v, sceneApi) ?? v
        : (v) => alignExtent(descriptor, initialNode, v, sceneApi),
      connectionSnapActive: !mods.altKey,
      connectionSnap: descriptor.connectionSnap
        ? (v) => descriptor.connectionSnap?.(initialNode, v, sceneApi) ?? v
        : undefined,
    })
    return Math.min(max, Math.max(min, snapped))
  }
  const initialValue = descriptor.currentValue(initialNode)
  let last = initialValue
  return {
    overrideId: binding.overrideId,
    prepareCommit: binding.prepareCommit,
    commit: binding.commit,
    initialValue,
    factor: linearResizeFactor(descriptor),
    min,
    max,
    value,
    patch: (next, mods) => binding.apply(next, mods),
    move(raw, mods) {
      last = value(raw, mods, last)
      return binding.apply(last, mods)
    },
    related: binding.related,
  }
}

/**
 * The sweep a pointer makes about an angle handle's pivot, from the bearing at
 * grab. Whole-node rotation wraps to [-π, π]; other angle handles (a stair's
 * sweep) accumulate past a full turn.
 */
export function createAngleSweep(
  descriptor: Pick<AngleHandle, 'shape'>,
  initialBearing: number,
): (bearing: number) => number {
  if (descriptor.shape !== 'rotate') return createAngleAccumulator(initialBearing)
  return (bearing) =>
    Math.atan2(Math.sin(bearing - initialBearing), Math.cos(bearing - initialBearing))
}

/** Whole-node rotation snaps to the angle step; Alt, `continuous` or snapping off keep it free. */
export function resolveAngleDelta(
  descriptor: Pick<AngleHandle, 'shape' | 'continuous'>,
  sweep: number,
  altKey: boolean,
): number {
  if (descriptor.shape !== 'rotate' || descriptor.continuous || altKey || !isAngleSnapActive())
    return sweep
  return Math.round(sweep / DEFAULT_ANGLE_STEP) * DEFAULT_ANGLE_STEP
}

/** Angle drags take the raw sweep from `createAngleSweep`. */
export function createAngleDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
}: {
  descriptor: AngleHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
}): DescriptorDrag<number> & { delta(sweep: number, altKey: boolean): number } {
  const delta = (sweep: number, altKey: boolean) => resolveAngleDelta(descriptor, sweep, altKey)
  return {
    overrideId: descriptor.target?.(initialNode, sceneApi) ?? nodeId,
    prepareCommit: descriptor.prepareCommit
      ? (patch: Partial<AnyNode>) => descriptor.prepareCommit!(initialNode, patch, sceneApi)
      : undefined,
    delta,
    move: (sweep, mods) =>
      descriptor.apply(initialNode, delta(sweep, mods.altKey), sceneApi) as Partial<AnyNode>,
  }
}

/** Align a footprint's edges, not its centre, to the grid. */
function snapEdgesToGrid(center: number, size: number, step: number): number {
  if (!(step > 0) || !(size > 0)) return Math.round(center / step) * step
  const min = center - size / 2
  return Math.round(min / step) * step + size / 2
}

/**
 * Point drags take the pointer's travel in the node's parent frame. The dragged
 * point is the node's position when it has one, else the handle's own point.
 * The axis off the drag plane stays pinned.
 */
export function createPointDrag({
  descriptor,
  initialNode,
  nodeId,
  sceneApi,
  start,
}: {
  descriptor: PointHandle<AnyNode>
  initialNode: AnyNode
  nodeId: AnyNodeId
  sceneApi: SceneApi
  /** The dragged point in the parent frame at grab. */
  start: readonly [number, number, number]
}): DescriptorDrag<readonly [number, number, number]> {
  const planar = descriptor.plane === 'node-normal' ? 1 : 2
  return {
    overrideId: descriptor.target?.(initialNode, sceneApi) ?? nodeId,
    move(delta, mods) {
      const next: [number, number, number] = [
        start[0] + delta[0],
        start[1] + delta[1],
        start[2] + delta[2],
      ]
      // Pin the off-plane axis: Y on the floor plane, depth on a wall face.
      if (planar === 2) next[1] = start[1]
      else next[2] = start[2]
      const extents = descriptor.snapExtents?.(initialNode, sceneApi)
      if (extents && isGridSnapActive() && !mods.altKey) {
        const step = useEditor.getState().gridSnapStep
        next[0] = snapEdgesToGrid(next[0], extents[0], step)
        next[planar] = snapEdgesToGrid(next[planar], extents[1], step)
      }
      return descriptor.apply(initialNode, next, sceneApi, mods) as Partial<AnyNode>
    },
  }
}
