'use client'

import { useMemo, useSyncExternalStore } from 'react'
import type { AnyNode } from '../schema/types'
import { shownNode, withHostLocalTransform } from './shown-tree'
import { useDrawnOverrides } from './use-live-node-overrides'
import { useDrawnTransforms } from './use-live-transforms'
import { useNode } from './use-scene-nodes'

/**
 * The node as a live gesture shows it: its override fields and its host-local
 * transform. Renderers use it so a rigid handle preview moves and turns the
 * node before commit.
 */
export function useLiveNode<T extends { id: string }>(node: T): T
export function useLiveNode<T extends { id: string }>(node: T | undefined): T | undefined
export function useLiveNode<T extends { id: string }>(node: T | undefined): T | undefined {
  const id = node?.id
  const override = useDrawnOverrides((state) => (id ? state.overrides.get(id) : undefined))
  const transform = useDrawnTransforms((state) => (id ? state.transforms.get(id) : undefined))
  return useMemo(
    () =>
      node && withHostLocalTransform(override ? ({ ...node, ...override } as T) : node, transform),
    [node, override, transform],
  )
}

/** `shownNode`, for what subscribes to it. */
export function useShownNode(id: string | null | undefined): AnyNode | undefined {
  useNode(id)
  const read = () => shownNode(id)
  return useSyncExternalStore(useDrawnOverrides.subscribe, read, read)
}
