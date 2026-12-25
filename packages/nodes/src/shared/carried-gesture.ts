import type { AnyNode, AnyNodeId } from '@pascal-app/core'
import { carriedEdit, showRefusal } from '@pascal-app/editor'
import { createLivePreview } from './live-preview'

type Update = { id: AnyNodeId; data: Partial<AnyNode> }
type SceneStore = {
  getState(): {
    nodes: Readonly<Record<AnyNodeId, AnyNode>>
    updateNodes(updates: Update[]): void
  }
}

/**
 * A drag that reshapes nodes, shown with what stands on them and written in one step. Where that
 * has no room the pointer says so, and there is nothing to write.
 */
export function createCarriedGesture(scene: SceneStore) {
  const live = createLivePreview()
  let shown: Update[] = []
  const end = () => {
    live.clear()
    showRefusal(null)
    shown = []
  }
  const now = () => carriedEdit(shown, scene.getState().nodes)
  return {
    show(update: Update[], at: readonly [number, number]) {
      shown = update
      const { update: whole, refusal } = now()
      showRefusal(refusal, [at[0], 0, at[1]])
      live.publish(whole)
    },
    canCommit: () => !now().refusal,
    commit() {
      scene.getState().updateNodes(now().update)
      end()
    },
    end,
  }
}
