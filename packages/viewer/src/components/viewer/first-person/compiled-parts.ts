import { Box3, type Mesh, type Object3D } from 'three'
import { CompilerStandIn } from '../../../engine/compiler/stand-in'
import type { CompilerPrimitive } from '../../../engine/compiler/types'

/** Drawn, and still where it stands when its node is at rest. */
const isStaticPart = ({ part, pickOnly }: CompilerPrimitive) =>
  part.visible !== false &&
  !pickOnly &&
  !part.metadata?.shadowOnly &&
  !part.metadata?.proceduralMotion

/**
 * What a compiled node collides with: its frame in the registry has no children, its parts are the
 * compiler's. `forEachGeometry` leaves out a storey that is not shown, and one the camera culls
 * still has to hold whoever stands on it, so the parts are read one by one, as they are posed now.
 */
export function* compiledMeshes({ compiler, nodeId }: CompilerStandIn): Generator<Mesh> {
  for (const key of compiler.identity.nodes.get(nodeId) ?? []) {
    const slot = compiler.identity.slots.get(key)
    if (slot && isStaticPart(slot.primitive)) yield compiler.proxy(slot)
  }
}

/** How many things a root is drawn with: 0 while it has only been mounted. */
export function drawnPartCount(root: Object3D | undefined): number {
  if (!(root instanceof CompilerStandIn)) return root?.children.length ?? 0
  return root.compiler.identity.nodes.get(root.nodeId)?.size ?? 0
}

/** The box of a root by itself, without the nodes below it in the document. */
export function ownBounds(root: Object3D, target = new Box3()): Box3 {
  if (!(root instanceof CompilerStandIn)) return target.setFromObject(root)
  root.compiler.expandNodeBounds(root.nodeId, target.makeEmpty())
  return target
}
