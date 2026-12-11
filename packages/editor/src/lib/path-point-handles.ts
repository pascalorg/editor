import { type AnyNode, type CanonicalHandleDescriptor, linkPorts, useScene } from '@pascal-app/core'
import { drawingPointSnapper, drawingSnapTargets } from './drawing-snap'

/** The same authored path points drive plan and canvas handles. */
export function pathPointHandles<N extends AnyNode>(
  node: N,
  field: string,
  points: readonly (readonly number[])[],
  height = 0,
): CanonicalHandleDescriptor<N>[] {
  const snap = drawingPointSnapper(node)
  let targets: ReturnType<typeof drawingSnapTargets> | undefined
  return points.map((point, index) => ({
    kind: 'point',
    field: `${field}.${index}`,
    endpoint: index === 0 ? 'start' : index === points.length - 1 ? 'end' : undefined,
    list: { field, index, minLength: 2 },
    placement: {
      position: () =>
        point.length === 2
          ? [point[0]!, height, point[1]!]
          : ([...point] as [number, number, number]),
    },
    apply: (initial, position, _scene, modifiers) => {
      const other = points[index === 0 ? 1 : index - 1]!
      const next = snap([position[0], position[2]], modifiers?.altKey ?? false, [
        other[0]!,
        other.at(-1)!,
      ])
      let value = point.length === 2 ? next : [next[0], position[1], next[1]]
      if (
        point.length === 3 &&
        (index === 0 || index === points.length - 1) &&
        !modifiers?.altKey
      ) {
        if (!targets || targets.nodes !== useScene.getState().nodes)
          targets = drawingSnapTargets(node.parentId!, node.id)
        const system = linkPorts(node)?.[0]?.system
        const nearest = targets.ports
          .filter((port) => port.system === system)
          .map((port) => ({
            port,
            distance: Math.hypot(...port.position.map((v, i) => v - position[i]!)),
          }))
          .sort((a, b) => a.distance - b.distance)[0]
        if (nearest && nearest.distance < 0.25) value = [...nearest.port.position]
      }
      const path = (initial as Record<string, unknown>)[field] as number[][]
      return { [field]: path.map((p, i) => (i === index ? value : p)) } as Partial<N>
    },
  }))
}
