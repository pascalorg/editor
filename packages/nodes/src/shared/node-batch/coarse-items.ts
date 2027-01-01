import { getViewerVisualBudget } from '@pascal-app/viewer'
import type { ViewerEngine } from '@pascal-app/viewer/engine'

export type CoarseItemsView = Partial<Pick<ViewerEngine, 'renderer' | 'viewportSize'>>

/** The share of the view height from which a lighter mesh reads as a broken object. */
const LARGE_IN_VIEW = 0.25
/** React mounts the finer mesh, and the batches take it back, some frames after it is handed over. */
const HANDOVER_FRAMES = 3

/**
 * The items that stand large in view with a lighter mesh, their own still on its way. Such an item
 * counts as settled, since something draws it, so only its load tells that the scene is not whole.
 */
export class CoarseItems {
  private frames = new Map<string, number>()

  get size() {
    return this.frames.size
  }

  /** Whether one of them has got its own mesh since the last call. */
  update(view: CoarseItemsView | null | undefined, loading: (id: string) => boolean): boolean {
    if (!view?.renderer || !view.viewportSize) return false
    const { height } = view.viewportSize
    const { models } = getViewerVisualBudget(view.renderer)
    const next = new Map<string, number>()
    for (const id of models.unshownInView(height * LARGE_IN_VIEW, height))
      next.set(id, HANDOVER_FRAMES)
    for (const [id, left] of this.frames) {
      if (next.has(id)) continue
      if (loading(id)) next.set(id, HANDOVER_FRAMES)
      else if (left > 1) next.set(id, left - 1)
    }
    const arrived = next.size < this.frames.size
    this.frames = next
    return arrived
  }
}
