import { useMemo } from 'react'
import useLiveNodeOverrides from './use-live-node-overrides'
import useLiveTransforms, { type LiveTransform } from './use-live-transforms'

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

/**
 * The node as a live gesture shows it: its override fields and its host-local
 * transform. Renderers use it so a rigid handle preview moves and turns the
 * node before commit.
 */
export function useLiveNode<T extends { id: string }>(node: T): T
export function useLiveNode<T extends { id: string }>(node: T | undefined): T | undefined
export function useLiveNode<T extends { id: string }>(node: T | undefined): T | undefined {
  const id = node?.id
  const override = useLiveNodeOverrides((state) => (id ? state.overrides.get(id) : undefined))
  const transform = useLiveTransforms((state) => (id ? state.transforms.get(id) : undefined))
  return useMemo(
    () =>
      node && withHostLocalTransform(override ? ({ ...node, ...override } as T) : node, transform),
    [node, override, transform],
  )
}
