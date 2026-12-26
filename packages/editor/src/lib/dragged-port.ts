import { type AnyNode, bestJoin, linkPorts, TUNING, useScene } from '@pascal-app/core'
import { isSnappingOff } from '../store/use-editor'
import { drawingSnapTargets } from './drawing-snap'

/** Heights this near are one height: a plan shows no other. */
const SAME_HEIGHT = 0.01

/** How far a port takes what is brought to it. With snapping off only what is right on it. */
export const portReach = (reach: number) => (isSnappingOff() ? TUNING.wall.touch : reach)

type Port = ReturnType<typeof drawingSnapTargets>['ports'][number]

/**
 * The connection an end of `node` plugs into, nearest to where the pointer has it. One is held for
 * the drag: the scene is read again only when it is written.
 */
export function draggedPortFinder(node: AnyNode) {
  let targets: ReturnType<typeof drawingSnapTargets> | undefined
  return (
    at: readonly number[],
    within: number = portReach(TUNING.run.connectionEnd),
    moving?: ReadonlySet<string>,
    inPlan = false,
  ): Port | null => {
    if (targets?.nodes !== useScene.getState().nodes)
      targets = drawingSnapTargets(node.parentId!, node.id)
    const { nodes, ports } = targets
    const end = { position: at, system: linkPorts(node)?.[0]?.system }
    const offers = ports.flatMap((port) => {
      const part = nodes[port.nodeId]
      if (!part || moving?.has(port.nodeId)) return []
      if (inPlan && Math.abs(port.position[1]! - at[1]!) > SAME_HEIGHT) return []
      return [{ a: { part: node, end }, b: { part, end: port }, port }]
    })
    return bestJoin(offers, { nodes, within })?.port ?? null
  }
}
