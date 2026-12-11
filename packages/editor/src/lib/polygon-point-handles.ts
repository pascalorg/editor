import {
  type AnyNode,
  type CanonicalHandleDescriptor,
  derivedDetachPatch,
  isDerivedNode,
  nodeRegistry,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import useEditor, { isGridSnapActive } from '../store/use-editor'
import { drawingPointSnapper, drawingSnapTargets } from './drawing-snap'
import { resolveSlabEdgeBandSnap } from './slab-plan-snap'
import { clearSurfacePlanSnapFeedback } from './surface-plan-snap'

type Point = [number, number]
function ringOf(node: AnyNode, field: string): Point[] {
  return field
    .split('.')
    .reduce<unknown>((value, key) => (value as Record<string, unknown>)[key], node) as Point[]
}
function ringPatch<N extends AnyNode>(node: N, field: string, ring: Point[]): Partial<N> {
  const [key, index] = field.split('.')
  if (index === undefined)
    return { ...(isDerivedNode(node) ? derivedDetachPatch(node) : {}), [key!]: ring } as Partial<N>
  const lists = [...(node as unknown as Record<string, Point[][]>)[key!]!]
  lists[Number(index)] = ring
  return { [key!]: lists } as Partial<N>
}

/** One point-list description supplies corners, edges and insertion in both projections. */
export function polygonPointHandles<N extends AnyNode>(
  node: N,
  field: string,
  polygon: Point[],
  height: number,
): CanonicalHandleDescriptor<N>[] {
  let targets: ReturnType<typeof drawingSnapTargets> | undefined
  const snap = drawingPointSnapper(node)
  return polygon.flatMap((point, index): CanonicalHandleDescriptor<N>[] => {
    const next = polygon[(index + 1) % polygon.length]!
    const midpoint: Point = [(point[0] + next[0]) / 2, (point[1] + next[1]) / 2]
    return [
      {
        kind: 'point',
        field: `${field}.${index}`,
        list: { field, index, minLength: 3 },
        placement: { position: () => [point[0], height, point[1]] },
        apply: (initial, position, _scene, modifiers) => {
          const point = snap([position[0], position[2]], modifiers?.altKey ?? false)
          return ringPatch(
            initial,
            field,
            ringOf(initial, field).map((p, i) => (i === index ? point : p)),
          )
        },
      },
      {
        kind: 'point',
        field,
        placement: {
          position: () => [(point[0] * 3 + next[0]) / 4, height, (point[1] * 3 + next[1]) / 4],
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
          const grip: Point = [(point[0] * 3 + next[0]) / 4, (point[1] * 3 + next[1]) / 4]
          const distance = (position[0] - grip[0]) * nx + (position[2] - grip[1]) * nz
          let edge: [Point, Point] = [
            [point[0] + nx * distance, point[1] + nz * distance],
            [next[0] + nx * distance, next[1] + nz * distance],
          ]
          if (!modifiers?.altKey) {
            const snapped = resolveSlabEdgeBandSnap({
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
          return ringPatch(
            initial,
            field,
            ringOf(initial, field).map((p, i) =>
              i === index ? edge[0] : i === (index + 1) % polygon.length ? edge[1] : p,
            ),
          )
        },
      },
      {
        kind: 'action',
        shape: 'corner-picker',
        nodeHeight: () => 0,
        placement: { position: () => [midpoint[0], height + 0.12, midpoint[1]] },
        onActivate: (initial, scene) => {
          const ring = [...ringOf(initial, field)]
          ring.splice(index + 1, 0, midpoint)
          const patch = ringPatch(initial, field, ring)
          if (
            !nodeRegistry
              .get(initial.type)
              ?.placement?.validate?.({ ...initial, ...patch }, scene.nodes())
          )
            scene.update(initial.id, patch)
        },
      },
    ]
  })
}

export function deleteHandleListPoint(
  node: AnyNode,
  list: { field: string; index: number; minLength: number },
  scene: SceneApi,
) {
  const ring = ringOf(node, list.field)
  if (ring.length <= list.minLength) return
  const patch = ringPatch(
    node,
    list.field,
    ring.filter((_, i) => i !== list.index),
  )
  if (!nodeRegistry.get(node.type)?.placement?.validate?.({ ...node, ...patch }, scene.nodes()))
    scene.update(node.id, patch)
}
