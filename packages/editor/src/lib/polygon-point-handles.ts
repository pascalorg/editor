import {
  type AnyNode,
  type CanonicalHandleDescriptor,
  cornerWithItsCurves,
  moveOutlineCorners,
  nodeRegistry,
  outlineSidesInHand,
  type PointHandle,
  placementRefusal,
  type SceneApi,
  sideMiddle,
  TUNING,
  useScene,
} from '@pascal-app/core'
import useEditor, { isGridSnapActive } from '../store/use-editor'
import { drawingPointSnapper, drawingSnapTargets } from './drawing-snap'
import { nodeWith } from './node-with'
import { outlineIn, outlineRefusal, sameOutline } from './outline-refusal'
import { resolveSlabEdgeBandSnap } from './slab-plan-snap'
import { writeSurfaceEdit } from './surface-edit'
import { clearSurfacePlanSnapFeedback } from './surface-plan-snap'

type Point = [number, number]
const ringOf = (node: AnyNode, field: string) => outlineIn(node, field)!
function ringPatch<N extends AnyNode>(node: N, field: string, ring: Point[]): Partial<N> {
  const [key, index] = field.split('.')
  if (index === undefined) return { [key!]: ring } as Partial<N>
  const lists = [...(node as unknown as Record<string, Point[][]>)[key!]!]
  lists[Number(index)] = ring
  return { [key!]: lists } as Partial<N>
}

/** Spread as plain objects: two patches of every kind spread together is a union tsc cannot hold. */
const withAlso = <N extends AnyNode>(patch: Partial<N>, also: Partial<N> | undefined) =>
  ({ ...(patch as object), ...(also as object | undefined) }) as Partial<N>

/**
 * The outline shaped last: its corners stay where they are from one drag to the next. A release can
 * store the list from another point on, so they are found again by where they are.
 */
let shapedLast: { of: string; rest: Point[]; corners: readonly number[]; at: Point[] } | undefined

function sidesInHand(of: string, ring: Point[], rest: Point[] = ring) {
  const last = shapedLast?.of === of ? shapedLast : undefined
  const near = TUNING.outline.sameCornerM
  const found = last?.at.map(([x, z]) =>
    rest.findIndex((point) => Math.hypot(point[0] - x, point[1] - z) < near),
  )
  const known =
    last && sameOutline(last.rest, rest)
      ? last.corners
      : found?.every((i) => i >= 0)
        ? found
        : undefined
  const outline = outlineSidesInHand(ring, rest, known)
  if (ring.length === rest.length)
    shapedLast = { of, rest, corners: outline.corners, at: outline.corners.map((i) => ring[i]!) }
  return outline
}

/**
 * One point-list description supplies corners, sides and insertion in both projections. What is a
 * corner and what a side is `outlineSides`': a curve is one side, its points have no dots.
 */
export function polygonPointHandles<N extends AnyNode>(
  node: N,
  field: string,
  polygon: Point[],
  height: number | ((x: number, z: number) => number),
  {
    also,
    rest = outlineIn(useScene.document.get(node.id) ?? node, field),
  }: {
    /** What a hand-made outline writes beside its points (`PointHandle.list.also`). */
    also?: Partial<N>
    /** The outline as it was before it was taken in hand, in the order `polygon` has. */
    rest?: Point[]
  } = {},
): CanonicalHandleDescriptor<N>[] {
  const heightAt = typeof height === 'function' ? height : () => height
  let targets: ReturnType<typeof drawingSnapTargets> | undefined
  const snap = drawingPointSnapper(node)
  const turns = polygon.reduce((sum, [x, z], i) => {
    const next = polygon[(i + 1) % polygon.length]!
    return sum + x * next[1] - next[0] * z
  }, 0)
  const shaped = (initial: N, ring: Point[]) => withAlso(ringPatch(initial, field, ring), also)
  const outline = sidesInHand(`${node.id}.${field}`, polygon, rest)
  const moved = (initial: N, corners: [number, Point][]) =>
    shaped(initial, moveOutlineCorners(ringOf(initial, field), outline, new Map(corners)))
  return outline.sides.flatMap((run): CanonicalHandleDescriptor<N>[] => {
    const { from: index, to, curved } = run
    const point = polygon[index]!
    const next = polygon[to]!
    const { point: midpoint, after } = sideMiddle(polygon, run)
    const corner: CanonicalHandleDescriptor<N> = {
      kind: 'point',
      role: 'corner',
      field: `${field}.${index}`,
      list: {
        field,
        index,
        minLength: 3,
        also,
        along: cornerWithItsCurves(index, outline),
      },
      outline: field,
      placement: { position: () => [point[0], heightAt(point[0], point[1]), point[1]] },
      apply: (initial, position, _scene, modifiers) =>
        moved(initial, [[index, snap([position[0], position[2]], modifiers?.altKey ?? false)]]),
    }
    const side: CanonicalHandleDescriptor<N> = {
      // The whole side, square to the line between its ends: its arrow points out of the outline.
      kind: 'point',
      axis: 'x',
      field,
      outline: field,
      placement: {
        position: () => [midpoint[0], heightAt(midpoint[0], midpoint[1]), midpoint[1]],
        rotationY: () =>
          Math.atan2(next[0] - point[0], next[1] - point[1]) + (turns < 0 ? Math.PI : 0),
      },
      apply: (initial, position, scene, modifiers) => {
        clearSurfacePlanSnapFeedback()
        if (!targets || targets.nodes !== useScene.getState().nodes)
          targets = drawingSnapTargets(initial.parentId!, initial.id)
        const dx = next[0] - point[0],
          dz = next[1] - point[1]
        const length = Math.hypot(dx, dz)
        if (length < 1e-6) return {}
        const nx = -dz / length,
          nz = dx / length
        const distance = (position[0] - midpoint[0]) * nx + (position[2] - midpoint[1]) * nz
        let edge: [Point, Point] = [
          [point[0] + nx * distance, point[1] + nz * distance],
          [next[0] + nx * distance, next[1] + nz * distance],
        ]
        if (!modifiers?.altKey) {
          // A curve has no straight edge to lay along a wall.
          const snapped = curved
            ? null
            : resolveSlabEdgeBandSnap({
                edge,
                levelId: initial.parentId,
                nodes: scene.nodes(),
                walls: targets.bands,
                magnetic: true,
              })
          if (snapped) edge = snapped.edge
          else if (isGridSnapActive()) {
            const step = useEditor.getState().gridSnapStep
            const delta = Math.round(distance / step) * step
            edge = [
              [point[0] + nx * delta, point[1] + nz * delta],
              [next[0] + nx * delta, next[1] + nz * delta],
            ]
          }
        }
        return moved(initial, [
          [index, edge[0]],
          [to, edge[1]],
        ])
      },
    }
    if (curved) return [corner, side]
    return [
      corner,
      side,
      {
        kind: 'point',
        role: 'add',
        becomes: `${field}.${after + 1}`,
        field,
        outline: field,
        placement: {
          position: () => [midpoint[0], heightAt(midpoint[0], midpoint[1]), midpoint[1]],
        },
        apply: (initial, position, _scene, modifiers) => {
          const away = Math.hypot(position[0] - midpoint[0], position[2] - midpoint[1]) > 1e-6
          const ring = [...ringOf(initial, field)]
          ring.splice(
            after + 1,
            0,
            away ? snap([position[0], position[2]], modifiers?.altKey ?? false) : midpoint,
          )
          return shaped(initial, ring)
        },
      },
    ]
  })
}

/** Takes a point out of its list. What it says is why the point stays. */
export function deleteHandleListPoint(
  node: AnyNode,
  { list, outline, plan }: PointHandle<AnyNode>,
  scene: SceneApi,
): string | null | undefined {
  if (!list) return
  const ring = (list.points as Point[] | undefined) ?? ringOf(node, list.field)
  const gone = list.along ?? [list.index]
  const left = ring.filter((_, i) => !gone.includes(i))
  if (left.length < list.minLength) return
  const crossed = outline && outlineRefusal(left, ring)
  if (crossed) return crossed
  const patch = withAlso(ringPatch(node, list.field, left), list.also)
  if (plan) {
    const edit = plan(node, patch, scene)
    if (edit?.refused) return edit.reason
    if (edit) scene.applyChanges?.(edit.changes)
    return
  }
  const placement = nodeRegistry.forNode(node)?.placement
  const refused = placementRefusal(placement, nodeWith(node, patch), scene.nodes())
  if (!refused) writeSurfaceEdit(node.id, patch, (data) => scene.update(node.id, data))
  return refused
}
