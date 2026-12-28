import { equal } from '../document/values'
import type { AnyNode, AnyNodeId } from '../schema/types'
import { liveSceneDocument } from './scene-document-owner'
import { getDrawnNode, useDrawnOverrides } from './use-live-node-overrides'
import { type LiveTransform, useDrawnTransforms } from './use-live-transforms'

/** A host-local live transform written over the node's own position and yaw. */
export function withHostLocalTransform<T>(node: T, transform: LiveTransform | undefined): T {
  if (!transform?.hostLocal) return node
  const fields = node as { position?: unknown; rotation?: unknown }
  if (!Array.isArray(fields.position)) return node
  const rotation = fields.rotation
  return {
    ...node,
    position: transform.position,
    rotation: Array.isArray(rotation)
      ? [rotation[0], transform.rotation, rotation[2]]
      : typeof rotation === 'number'
        ? transform.rotation
        : rotation,
  }
}

const placed = new WeakMap<object, AnyNode>()

/**
 * The node where a gesture proposes it: its parent, its children and what else a preview says of
 * it, all but its position, which moves with every step. The same object while none of that changes:
 * it is for what subscribes, and `posedNode` for what is built from where a node stands.
 */
export function shownNode(id: string | null | undefined): AnyNode | undefined {
  const stored = id ? liveSceneDocument.transient.standing(id) : undefined
  if (!stored) return
  const node = getDrawnNode(stored)
  if (node === stored) return stored
  const next = {
    ...node,
    ...('position' in stored && { position: stored.position }),
  } as AnyNode
  const before = placed.get(stored)
  if (before && equal(before, next)) return before
  placed.set(stored, next)
  return next
}

/**
 * The node as a gesture shows it now, where it does: for what is made from it. One held over a host
 * is shown there though something else draws it and its own drawing is hidden.
 */
export function posedNode<T extends AnyNode>(node: T): T {
  const held = !!useDrawnOverrides.getState().get(node.id)?.parentId
  const effective = held ? { ...getDrawnNode(node), visible: true } : getDrawnNode(node)
  const live = useDrawnTransforms.getState().get(node.id)
  return live?.hostLocal ? withHostLocalTransform(effective, live) : effective
}

/** The nodes that hang on a surface of this one, as a gesture proposes them, where it does. */
export function shownHosted(id: AnyNodeId): AnyNode[] {
  const { overrides } = useDrawnOverrides.getState()
  const ids = new Set([
    ...liveSceneDocument.byHost(id).map((node) => node.id),
    ...(overrides.keys() as Iterable<AnyNodeId>),
    ...(Object.keys(liveSceneDocument.transient.shown().added ?? {}) as AnyNodeId[]),
  ])
  return [...ids].flatMap((key) => {
    const stored = liveSceneDocument.transient.standing(key)
    const node = stored && posedNode(stored)
    return node && 'hostedBy' in node && node.hostedBy?.hostId === id ? node : []
  })
}
