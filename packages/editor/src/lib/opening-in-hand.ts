import { type AnyNode, openingHostFeatures, useScene } from '@pascal-app/core'
import { getMovingNode } from '../store/use-interaction-scope'
import usePlacementPreview from '../store/use-placement-preview'

/**
 * The opening whose hole the pointer may be looking through: the one shown in its host, else the
 * stored one being moved, which cuts its host until it is shown somewhere else.
 */
export function openingInHand(): AnyNode | null {
  const shown = usePlacementPreview.getState().node
  const host = shown?.parentId ? useScene.document.get(shown.parentId) : undefined
  return host && openingHostFeatures(host).length ? shown : getMovingNode()
}
