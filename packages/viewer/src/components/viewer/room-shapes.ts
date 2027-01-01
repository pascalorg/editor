import {
  type AnyNode,
  type AnyNodeId,
  getDrawnNode,
  isNativeWall,
  nodeGeometryChanged,
  shownNode,
  useInteractive,
} from '@pascal-app/core'
import type { CompilerPrimitive } from '../../engine/compiler/types'

type Shape = {
  /** Every part and where it stands. */
  drawn: string
  /** How far each leaf, sash or shutter is open. */
  open: string
  frame: string
  node: AnyNode
  host?: AnyNode
}

/** `room`: its room sees another shape. `pose`: only what opens has moved. */
export type RoomChange = 'none' | 'pose' | 'room'

const changed = (now?: AnyNode, before?: AnyNode) =>
  now !== before && nodeGeometryChanged(now as never, before as never)

/** What each wall, door and window looked like when it was last told to the rooms around it. */
export class RoomShapes {
  private readonly known = new Map<string, Shape>()

  read(stored: AnyNode, primitives: Iterable<CompilerPrimitive>): RoomChange {
    const node = getDrawnNode(stored)
    const parts = [...primitives]
    const pose = node as { [key: string]: unknown }
    const { doors, windows } = useInteractive.getState()
    const id = node.id as AnyNodeId
    const shape: Shape = {
      drawn: parts
        .map(({ geometryHash, matrix }) => `${geometryHash}@${matrix.elements.join(',')}`)
        .join('|'),
      open: isNativeWall(node)
        ? ''
        : JSON.stringify([
            pose.swingAngle,
            pose.operationState,
            pose.shutterOpen,
            pose.rollerShutterOpen,
            doors[id],
            windows[id],
          ]),
      frame: parts[0]?.frame?.elements.join(',') ?? '',
      node,
      host: shownNode(node.parentId),
    }
    const before = this.known.get(node.id)
    this.known.set(node.id, shape)
    if (before?.drawn === shape.drawn) return 'none'
    return before &&
      before.open !== shape.open &&
      before.frame === shape.frame &&
      !changed(shape.node, before.node) &&
      !changed(shape.host, before.host)
      ? 'pose'
      : 'room'
  }

  forget(id: string): void {
    this.known.delete(id)
  }

  clear(): void {
    this.known.clear()
  }
}
