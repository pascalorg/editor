import {
  type AnyNode,
  type AnyNodeId,
  defaultI18n,
  type FenceNode,
  formatAngleRadians,
  formatLinearMeasurement,
  getFenceCenterlineLength,
  type HandleDragModifiers,
  type HandleEditPlan,
  type HandleReadout,
  type PointHandle,
  type SceneApi,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import {
  getAngleToSegmentReference,
  getSegmentAngleReferenceAtPoint,
} from '../components/tools/shared/segment-angle'
import type { SnapLine } from '../components/tools/wall/wall-drafting'
import { draggedPortFinder } from './dragged-port'
import { drawingPointSnapper, drawingSnapTargets, snapLineOf } from './drawing-snap'
import { nodeWith } from './node-with'

type PlanPoint = [number, number]
type Nodes = Readonly<Record<string, AnyNode>>
type End = 'start' | 'end'

export type PathPointHandlesOptions<N extends AnyNode> = {
  /** Where a plan point has its handle, in the node's own space. On the floor when absent. */
  place?: (node: N, point: PlanPoint, scene: SceneApi) => readonly [number, number, number]
  /** How high its length is written while an end is dragged; not at all when absent. */
  measureAt?: (node: N, scene: SceneApi) => number
  /** The nodes that come along with an end, unless Alt is held. */
  joined?: (node: N, end: End, nodes: Nodes) => readonly AnyNode[]
  /** All a release writes, when a dragged point changes more than its node. */
  plan?: (
    node: N,
    patch: Partial<N>,
    scene: SceneApi,
    drag: { index: number; end?: End; detached: boolean },
  ) => HandleEditPlan | null
}

const planOf = (point: readonly number[]): PlanPoint => [point[0]!, point.at(-1)!]
/** Shorter than this, a side is a speck nobody can take hold of again. */
const MIN_SIDE = 0.05

/** What holding Alt does, or is doing, to an end that takes others along. */
export const detachHint = (
  at: [number, number, number],
  modifiers?: HandleDragModifiers,
): HandleReadout => ({
  text: modifiers?.altKey
    ? defaultI18n._(/* i18n */ { id: 'node.wall.end.detaching', message: 'Detaching corner' })
    : defaultI18n._(/* i18n */ { id: 'node.wall.end.altToDetach', message: 'Alt to detach' }),
  at,
})

/** The angle an end makes with a line it meets there, else the far end's. */
function angleShown(line: SnapLine, end: End, beside: readonly SnapLine[]): HandleReadout[] {
  for (const at of [line[end], line[end === 'start' ? 'end' : 'start']]) {
    const own = getSegmentAngleReferenceAtPoint(at, line)
    for (const other of beside) {
      const met = getSegmentAngleReferenceAtPoint(at, other)
      const angle = own && met ? getAngleToSegmentReference(own.vector, met) : null
      if (angle !== null) return [{ text: formatAngleRadians(angle), at: [at[0], 0.34, at[1]] }]
    }
  }
  return []
}

/**
 * The points a line is drawn through, as handles in both views: a list of them (`path`), or its
 * two ends (`start`, `end`). A point lands where the kind's tool would have drawn it.
 */
export function pathPointHandles<N extends AnyNode>(
  node: N,
  field: string | readonly ['start', 'end'],
  { place, measureAt, joined, plan }: PathPointHandlesOptions<N> = {},
): PointHandle<N>[] {
  const list = typeof field === 'string' ? field : null
  const pointsOf = (n: N) => {
    const fields = n as unknown as Record<string, readonly number[]>
    return list
      ? (fields[list] as unknown as readonly (readonly number[])[])
      : [fields.start!, fields.end!]
  }
  const points = pointsOf(node)
  return points.map((point, index): PointHandle<N> => {
    const end = index === 0 ? 'start' : index === points.length - 1 ? 'end' : undefined
    let corner: { nodes: Nodes; nodesAt: readonly AnyNode[]; ids: ReadonlySet<string> } | null =
      null
    /** What comes along, read again only when the scene is written. */
    const atCorner = () => {
      const { nodes } = useScene.getState()
      if (corner?.nodes !== nodes) {
        const now = (nodes[node.id as AnyNodeId] ?? node) as N
        const nodesAt = (end && joined?.(now, end, nodes)) || []
        corner = { nodes, nodesAt, ids: new Set([node.id, ...nodesAt.map(({ id }) => id)]) }
      }
      return corner
    }
    const snap = drawingPointSnapper(node, () => atCorner().ids)
    const portNear = draggedPortFinder(node)
    let planned: { nodes: Nodes; key: string; edit: HandleEditPlan | null } | null = null
    return {
      kind: 'point',
      field: list ? `${list}.${index}` : end!,
      endpoint: end,
      ...(list && { list: { field: list, index, minLength: 2 } }),
      placement: {
        position: (n, scene) => {
          const at = pointsOf(n)[index] ?? point
          if (at.length === 3) return at as [number, number, number]
          return place?.(n, planOf(at), scene) ?? [at[0]!, 0, at[1]!]
        },
      },
      apply: (initial, position, _scene, modifiers) => {
        const alt = !!modifiers?.altKey
        const was = pointsOf(initial)
        const other = planOf(was[index === 0 ? 1 : index - 1]!)
        const next = snap([position[0], position[2]], alt, other)
        let value: number[] = point.length === 2 ? next : [next[0], position[1], next[1]]
        if (point.length === 3 && end && !alt) {
          const port = portNear(position, undefined, atCorner().ids, modifiers?.inPlan)
          if (port) value = [...port.position]
        }
        const apart = (from: readonly number[], to: readonly number[]) =>
          Math.hypot(...to.map((v, i) => v - from[i]!))
        const collapses = [was[index - 1], was[index + 1]].some(
          (side) => side && apart(side, value) < Math.min(MIN_SIDE, apart(side, was[index]!)),
        )
        if (collapses) return {}
        return (
          list ? { [list]: was.map((p, i) => (i === index ? value : [...p])) } : { [end!]: value }
        ) as Partial<N>
      },
      ...(plan && {
        plan: (initial, patch, scene, modifiers) => {
          const nodes = scene.nodes()
          const detached = !!modifiers?.altKey
          const key = JSON.stringify([patch, detached])
          if (planned?.nodes !== nodes || planned.key !== key)
            planned = {
              nodes,
              key,
              edit: Object.keys(patch).length
                ? plan(initial, patch, scene, { index, end, detached })
                : null,
            }
          return planned.edit
        },
      }),
      ...((measureAt || joined) && {
        readout: (initial, patch, scene, modifiers): readonly HandleReadout[] => {
          const line = { ...initial, ...patch }
          const [x, z] = planOf(pointsOf(line)[index]!)
          const { nodesAt } = atCorner()
          const items: HandleReadout[] = []
          const own = measureAt && end && snapLineOf(line)
          if (own) {
            const { unit, metricNotation } = useViewer.getState()
            const length = getFenceCenterlineLength(line as unknown as FenceNode)
            items.push({
              text: formatLinearMeasurement(length, unit, metricNotation),
              at: [
                (own.start[0] + own.end[0]) / 2,
                measureAt(line, scene),
                (own.start[1] + own.end[1]) / 2,
              ],
            })
            const shown = new Map(planned?.edit?.writes)
            const beside = drawingSnapTargets(node.parentId!).lines.flatMap((other) => {
              if (other.id === node.id) return []
              const data = shown.get(other.id)
              return (data ? snapLineOf(nodeWith(scene.get(other.id), data)) : other) ?? []
            })
            items.push(...angleShown(own, end, beside))
          }
          if (nodesAt.length) items.push(detachHint([x, -0.3, z], modifiers))
          return items
        },
      }),
    }
  })
}
