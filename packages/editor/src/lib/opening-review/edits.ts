import { type AnyNodeId, hasSceneHistoryDrafts, useScene } from '@pascal-app/core'
import {
  type OpeningIssue,
  type OpeningReview,
  prepareOpeningEdits,
} from '@pascal-app/core/building'
import { hasLiveGestures } from '../gesture-lifecycle'

/** Recheck the retained document snapshot and permissions before the single undoable write. */
export function applyOpeningEdits(
  review: OpeningReview,
  eligibleIds: ReadonlySet<string>,
): OpeningIssue | null {
  const scene = useScene.getState()
  if (scene.readOnly) return 'readOnly'
  if (scene.nodes !== review.nodes || review.edits.some(({ id }) => !eligibleIds.has(id)))
    return 'stale'
  if (
    hasSceneHistoryDrafts() ||
    hasLiveGestures() ||
    !useScene.temporal.getState().isTracking ||
    useScene.document.history.isPaused()
  )
    return 'locked'
  const checked = prepareOpeningEdits(scene.nodes, review.edits)
  if (!checked.canApply) {
    return checked.rows.find(({ issue }) => issue && issue !== 'unchanged')?.issue ?? 'unchanged'
  }
  try {
    scene.updateNodes(checked.updates)
  } catch {
    return 'invalid'
  }
  const committed = useScene.getState()
  if (committed.nodes === scene.nodes) return 'stale'
  for (const { id } of checked.updates) {
    committed.markDirty(id)
    const parentId = committed.nodes[id]?.parentId
    if (parentId) committed.markDirty(parentId as AnyNodeId)
  }
  return null
}
