import {
  type AnyNode,
  type AnyNodeId,
  findLevelAncestorId,
  isNativeDoor,
  isNativeWall,
  isNativeWindow,
  nodeRegistry,
  useScene,
} from '@pascal-app/core'
import { pendingCompiledFrameCount } from '../../lib/compiled-frame-sync'

/** Longest a linked floor stays empty for its prototype once the builds stop getting fewer. */
export const PROTOTYPE_STALL_MS = 2000

export type PrototypeWaits = Map<string, { left: number; since: number }>

/** Compiler work of the whole scene, and the marked geometry of this floor. */
function buildsLeft(prototypeId: string, nodes: Readonly<Record<string, AnyNode>>) {
  let left = pendingCompiledFrameCount()
  for (const id of useScene.getState().dirtyNodes) {
    const node = nodes[id]
    if (
      node &&
      (isNativeWall(node) ||
        isNativeDoor(node) ||
        isNativeWindow(node) ||
        nodeRegistry.forNode(node)?.geometry) &&
      findLevelAncestorId(id as AnyNodeId, nodes) === prototypeId
    )
      left++
  }
  return left
}

/**
 * True while a floor still loads, so that its copies are not pooled again for every arrival. A count
 * that no longer falls does not hold them: a moving camera queues detail tiers without end, and no
 * frame drains the mark of a node the compiler already owns. Later builds refresh the copies.
 */
export function awaitsPrototype(
  waits: PrototypeWaits,
  prototypeId: string,
  nodes: Readonly<Record<string, AnyNode>>,
): boolean {
  const left = buildsLeft(prototypeId, nodes)
  const now = performance.now()
  const wait = waits.get(prototypeId)
  if (left && (!wait || left < wait.left)) {
    waits.set(prototypeId, { left, since: now })
    return true
  }
  if (left && wait && now - wait.since < PROTOTYPE_STALL_MS) return true
  waits.delete(prototypeId)
  return false
}
