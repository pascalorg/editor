import { type AnyNode, useLiveNodeOverrides, useScene } from '@pascal-app/core'

/**
 * Calls `onChange` with the ids whose live override was set, replaced or cleared, as each
 * publish lands. Systems mark their dirty nodes from here instead of re-rendering on every
 * override write: a placement preview publishes one at cursor rate.
 */
export function subscribeLiveOverrideChanges(
  onChange: (changedIds: ReadonlySet<string>) => void,
): () => void {
  return useLiveNodeOverrides.subscribe((state, previous) => {
    if (state.overrides === previous.overrides) return
    const changedIds = new Set<string>()
    for (const [id, value] of state.overrides)
      if (previous.overrides.get(id) !== value) changedIds.add(id)
    for (const id of previous.overrides.keys()) if (!state.overrides.has(id)) changedIds.add(id)
    if (changedIds.size) onChange(changedIds)
  })
}

/**
 * Rebuilds the nodes a system `builds` as a gesture previews them. A system that works through dirty
 * marks hears nothing of a preview otherwise: gestures publish values and mark nothing.
 */
export function markLiveOverridesDirty(builds: (node: AnyNode) => boolean): () => void {
  return subscribeLiveOverrideChanges((changedIds) => {
    const scene = useScene.getState()
    for (const id of changedIds) {
      const node = useScene.document.get(id)
      if (node && !scene.dirtyNodes.has(node.id) && builds(node)) scene.markDirty(node.id)
    }
  })
}
