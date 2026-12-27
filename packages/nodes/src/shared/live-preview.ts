import { type AnyNode, type AnyNodeId, useLiveNodeOverrides, useScene } from '@pascal-app/core'
import { carriedEdit } from '@pascal-app/editor'
import { useCallback, useEffect, useRef } from 'react'

type NodeUpdate = { id: AnyNodeId; data: Partial<AnyNode> }

/**
 * A handle drag's transient preview through `useLiveNodeOverrides`: each frame
 * replaces the previous one, so a node the current frame no longer moves (a
 * detached or zero-delta follower) shows its committed state again.
 */
export function createLivePreview() {
  const previewed = new Set<AnyNodeId>()
  const drop = (id: AnyNodeId) => {
    useLiveNodeOverrides.getState().clear(id)
    if (useScene.getState().nodes[id]) useScene.getState().markDirty(id)
    previewed.delete(id)
  }
  return {
    publish(updates: NodeUpdate[]) {
      const scene = useScene.getState()
      const entries = updates
        .filter((update) => scene.nodes[update.id])
        .map((update) => [update.id, update.data as Record<string, unknown>] as const)
      const next = new Set(entries.map(([id]) => id))
      for (const id of [...previewed]) if (!next.has(id)) drop(id)
      useLiveNodeOverrides.getState().setMany(entries)
      for (const [id] of entries) {
        previewed.add(id)
        scene.markDirty(id)
      }
    },
    clear() {
      for (const id of [...previewed]) drop(id)
    },
  }
}

/**
 * Inspector slider preview through `useLiveNodeOverrides`: publishes only the
 * fields touched by the active drag, drops them on commit/cancel/unmount, and
 * never writes authored document nodes during pointer moves. What stands on the
 * nodes shows where it is carried.
 */
export function useNodesFieldPreview() {
  const fieldsRef = useRef(new Map<AnyNodeId, string[]>())
  const clear = useCallback(() => {
    if (fieldsRef.current.size === 0) return
    const overrides = useLiveNodeOverrides.getState()
    const scene = useScene.getState()
    for (const [id, keys] of fieldsRef.current) {
      overrides.clearFields(id, keys)
      if (scene.nodes[id]) scene.markDirty(id)
    }
    fieldsRef.current.clear()
  }, [])
  useEffect(() => clear, [clear])
  const preview = useCallback((updates: ReadonlyArray<NodeUpdate>) => {
    const scene = useScene.getState()
    const overrides = useLiveNodeOverrides.getState()
    const nextMap = new Map<AnyNodeId, string[]>()
    const entries: Array<readonly [AnyNodeId, Record<string, unknown>]> = []
    for (const { id, data } of carriedEdit(updates, scene.nodes).update) {
      if (!scene.nodes[id]) continue
      const keys = Object.keys(data)
      if (keys.length === 0) continue
      nextMap.set(id, keys)
      entries.push([id, data as Record<string, unknown>])
    }
    for (const [id, prevKeys] of fieldsRef.current) {
      const nextKeys = nextMap.get(id)
      if (!nextKeys) {
        overrides.clearFields(id, prevKeys)
        if (scene.nodes[id]) scene.markDirty(id)
      } else {
        const dropped = prevKeys.filter((key) => !nextKeys.includes(key))
        if (dropped.length > 0) overrides.clearFields(id, dropped)
      }
    }
    fieldsRef.current = nextMap
    if (entries.length > 0) {
      overrides.setMany(entries)
      for (const [id] of entries) scene.markDirty(id)
    }
  }, [])
  return { preview, clear }
}
