import { useLiveNodeOverrides } from '@pascal-app/core'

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
