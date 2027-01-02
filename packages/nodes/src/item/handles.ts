import {
  type AnyNodeId,
  type ExtentHandle,
  getScaledDimensions,
  type HandleDragModifiers,
  type ItemNode,
  type SceneApi,
} from '@pascal-app/core'
import { rotateVector } from '@pascal-app/core/procedural-items'
import {
  computeScaleForDimension,
  type DimensionAxis,
  editableDimensionAxes,
  isValidAssetDimension,
  MAX_ITEM_SCALE,
  MIN_ITEM_SCALE,
} from './dimensions'

/** How far outside the item's edge a side arrow stands, in metres. */
const EDGE_HANDLE_OFFSET = 0.24
/** The least height a side arrow floats above the item's base, so a flat item keeps a grip. */
const MIN_HANDLE_Y = 0.06

/** A side arrow grows its edge away from the item's center. */
export type ItemEdgeSide = 1 | -1

/**
 * The patch for resizing an item along one local axis. The item's origin is its base center,
 * so height grows from the base (its origin stays) while width and depth grow about the center
 * unless the opposite edge is anchored.
 *
 * Modifiers:
 * - Shift locks the aspect ratio (uniform scale on every axis).
 * - Ctrl/Meta resizes about the center instead of keeping the opposite edge fixed.
 */
export function resizeItemPatch(
  initial: ItemNode,
  axis: DimensionAxis,
  side: ItemEdgeSide,
  requested: number,
  modifiers?: HandleDragModifiers,
): Partial<ItemNode> {
  const dimensions = initial.asset.dimensions
  if (!isValidAssetDimension(dimensions[axis])) return {}
  const nextScale = computeScaleForDimension(
    dimensions,
    initial.scale,
    axis,
    requested,
    modifiers?.shiftKey === true,
  )
  if (!nextScale) return {}

  const currentSize = Math.abs(dimensions[axis] * initial.scale[axis])
  const nextSize = Math.abs(dimensions[axis] * nextScale[axis])
  const centered = modifiers?.ctrlKey === true || modifiers?.metaKey === true
  const change = nextSize - currentSize
  // Scaling about the center keeps the item's middle where it was. Its origin sits at the base,
  // so a height change (the dragged axis, or every axis with the aspect lock) moves the origin by
  // half the change along local Y.
  const heightOf = (scale: readonly number[]) =>
    isValidAssetDimension(dimensions[1]) ? Math.abs(dimensions[1] * scale[1]!) : 0
  const centeredShift = -(heightOf(nextScale) - heightOf(initial.scale)) / 2

  // A side drag keeps the opposite edge fixed: the origin moves half the size change toward the
  // dragged edge, in the item's local frame, then turns with the item into its parent frame.
  const local = centered
    ? centeredShift === 0
      ? null
      : [0, centeredShift, 0]
    : axis === 1
      ? null
      : axis === 0
        ? [side * (change / 2), 0, 0]
        : [0, 0, side * (change / 2)]
  if (!local) return { scale: nextScale }

  const offset = rotateVector([local[0]!, local[1]!, local[2]!], initial.rotation)
  return {
    scale: nextScale,
    position: [
      initial.position[0] + offset[0],
      initial.position[1] + offset[1],
      initial.position[2] + offset[2],
    ],
  }
}

/**
 * Whether an item stores its pose in its parent's frame, so a drag can resize it from an edge.
 * Wall-, ceiling-, roof-face- and surface-hosted items seat themselves against their host (a
 * wall item's depth, for one, is written by the item system), so scaling an edge would fight it.
 */
function isFreeStandingItem(node: ItemNode, scene?: SceneApi): boolean {
  if (
    node.surfaceBinding ||
    node.wallId ||
    node.roofSegmentId ||
    node.roofFace ||
    node.blockFaceId ||
    node.asset.attachTo
  )
    return false
  const parent = node.parentId ? scene?.get(node.parentId as AnyNodeId) : undefined
  return !(
    parent &&
    (parent.type === 'wall' ||
      parent.type === 'roof-segment' ||
      parent.type === 'block' ||
      parent.type === 'ceiling')
  )
}

function sideHandle(node: ItemNode, axis: 'x' | 'z', side: ItemEdgeSide): ExtentHandle<ItemNode> {
  const index: DimensionAxis = axis === 'x' ? 0 : 2
  const base = node.asset.dimensions[index]!
  return {
    kind: 'extent',
    axis,
    // 'min' anchors the -axis edge (the +side arrow grows outward); 'max' anchors the +axis edge.
    anchor: side === 1 ? 'min' : 'max',
    direction: side,
    field: `scale.${axis}`,
    gridSnap: true,
    centerResize: true,
    min: base * MIN_ITEM_SCALE,
    max: base * MAX_ITEM_SCALE,
    currentValue: (item) => Math.abs(getScaledDimensions(item)[index]),
    apply: (initial, size, _scene, modifiers) =>
      resizeItemPatch(initial, index, side, size, modifiers),
    placement: {
      position: (item) => {
        const size = getScaledDimensions(item)
        const edge = Math.abs(size[index]) / 2 + EDGE_HANDLE_OFFSET
        const y = Math.max(Math.abs(size[1]) / 2, MIN_HANDLE_Y)
        return axis === 'x' ? [side * edge, y, 0] : [0, y, side * edge]
      },
    },
  }
}

function heightHandle(node: ItemNode): ExtentHandle<ItemNode> {
  const base = node.asset.dimensions[1]!
  return {
    kind: 'extent',
    axis: 'y',
    anchor: 'min',
    direction: 1,
    field: 'scale.y',
    shape: 'tracker',
    gridSnap: true,
    centerResize: true,
    min: base * MIN_ITEM_SCALE,
    max: base * MAX_ITEM_SCALE,
    currentValue: (item) => Math.abs(getScaledDimensions(item)[1]),
    apply: (initial, height, _scene, modifiers) =>
      resizeItemPatch(initial, 1, 1, height, modifiers),
    placement: {
      position: (item) => [0, Math.abs(getScaledDimensions(item)[1]), 0],
    },
  }
}

/**
 * Drag-to-resize handles for a free-standing item: one arrow on each horizontal edge (width and
 * depth) and a top tracker for height, each steering the item's scale from the physical size the
 * drag shows. Edges keep the opposite edge fixed; Ctrl/Meta resizes about the center and Shift
 * locks the aspect ratio. The editor runs them in the plan (width/depth) and the 3D view (all).
 */
export function itemResizeHandles(node: ItemNode, scene?: SceneApi): ExtentHandle<ItemNode>[] {
  if (!isFreeStandingItem(node, scene)) return []
  const axes = new Set(editableDimensionAxes(node.asset.dimensions))
  const handles: ExtentHandle<ItemNode>[] = []
  if (axes.has(0)) handles.push(sideHandle(node, 'x', 1), sideHandle(node, 'x', -1))
  if (axes.has(2)) handles.push(sideHandle(node, 'z', 1), sideHandle(node, 'z', -1))
  if (axes.has(1)) handles.push(heightHandle(node))
  return handles
}
