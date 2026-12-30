import { untracked } from '../runtime/reader'
import { applySceneChanges } from './apply-changes'
import { type SceneLoss, sceneLoss } from './scene-loss'
import type { SceneChanges, SceneNodes } from './types'

export type Achieved = {
  created: Record<string, number>
  updated: number
  deleted: Record<string, number>
  /** The call left the scene as it was: what it reports was not built. */
  unchanged?: true
  /** Lights the scene had and no longer has, which counts by type do not show. */
  lost?: SceneLoss
}

const lostBetween = (before: SceneNodes, after: SceneNodes) => {
  const lost = sceneLoss(before, after)
  return lost ? { lost } : {}
}

const countByType = (ids: Iterable<string>, nodes: SceneNodes) => {
  const counts: Record<string, number> = {}
  for (const id of ids) {
    const type = nodes[id]?.type
    if (type) counts[type] = (counts[type] ?? 0) + 1
  }
  return counts
}

/**
 * What a mutating call really changed, read from the scene before and after its changes, so a
 * result never claims what the scene does not hold (a facade was once reported "applied" on 432
 * walls that placed no window). Cheap: one pass over the ids; a scene check per call is not (2.7 s
 * on a scene of 4,362 nodes).
 */
export function achievedChanges(nodes: SceneNodes, changes: SceneChanges): Achieved {
  // Only measured: what the call did, not something it was decided from.
  const before = untracked(nodes)
  const after = applySceneChanges(before as never, changes) as SceneNodes
  const created = Object.keys(after).filter((id) => !(id in before))
  const deleted = Object.keys(before).filter((id) => !(id in after))
  // Once per node, and only when its data changed: an update that writes what a node already
  // holds is no change.
  const updated = [...new Set((changes.update ?? []).map(({ id }) => id))].filter(
    (id) =>
      id in before &&
      id in after &&
      before[id] !== after[id] &&
      JSON.stringify(before[id]) !== JSON.stringify(after[id]),
  ).length
  return {
    created: countByType(created, after),
    updated,
    deleted: countByType(deleted, before),
    ...(created.length || deleted.length || updated ? {} : { unchanged: true as const }),
    ...lostBetween(before, after),
  }
}

/**
 * Reads changes made through a host's own write path. `before` must be a copy
 * when the host mutates the node map it returns.
 */
export function achievedBetween(before: SceneNodes, after: SceneNodes): Achieved {
  const created = Object.keys(after).filter((id) => !(id in before))
  const deleted = Object.keys(before).filter((id) => !(id in after))
  const updated = Object.keys(after).filter((id) => id in before && before[id] !== after[id]).length
  return {
    created: countByType(created, after),
    updated,
    deleted: countByType(deleted, before),
    ...(created.length || deleted.length || updated ? {} : { unchanged: true as const }),
    ...lostBetween(before, after),
  }
}
