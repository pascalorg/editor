import {
  type AnyNode,
  type AnyNodeId,
  type DocumentCommit,
  type Revision,
  useScene,
} from '@pascal-app/core'
import { useMemo } from 'react'
import { pendingBuildsAfterEdit } from '../index'
import { watchColliderEdits } from './collider-edits'

/** What is still to build after an edit, without the nodes whose colliders are kept on their own. */
function pendingGround(existing: ReadonlySet<AnyNodeId>, standsApart: (node: AnyNode) => boolean) {
  const { dirtyNodes, nodes } = useScene.getState()
  const exempt = new Set(existing)
  for (const id of dirtyNodes) {
    const node = nodes[id]
    if (node && standsApart(node)) exempt.add(id)
  }
  return pendingBuildsAfterEdit(exempt)
}

/**
 * Keeps a walk off an edit that is still being built: a commit comes frames before the objects and
 * geometry it asks for. The gate is shut from the commit to the frame its builds are drawn in, and
 * what the walker collides with may only be read again while it is open.
 */
function createEditGate() {
  // Apart from any world that was read: a scene with nothing to stand on has edits to wait for too.
  let settled: Revision | null = null
  return {
    isCurrent: () => settled === useScene.document.revision(),
    settle() {
      settled = useScene.document.revision()
    },
    close() {
      settled = null
    },
    /**
     * `onSettled` has to settle the gate. `onTimeout` is for an edit that no builder finishes. The
     * build of a node that `standsApart` holds nobody back: its model can take a minute to load.
     * `onEdit` is told of each commit right away.
     */
    watch: (
      onSettled: () => void,
      onTimeout: () => void,
      standsApart: (node: AnyNode) => boolean = () => false,
      onEdit?: (commit: DocumentCommit) => void,
    ) =>
      watchColliderEdits(
        (existing) => pendingGround(existing, standsApart),
        onSettled,
        onTimeout,
        onEdit,
      ),
  }
}

export const useEditGate = () => useMemo(createEditGate, [])
