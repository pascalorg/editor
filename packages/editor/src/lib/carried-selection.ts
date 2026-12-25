import { type AnyNode, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'

/** A move that is let go of leaves its node as it was, selected. A carried copy is gone. */
export function selectReleasedNode(node: AnyNode | null | undefined) {
  if (!node || node.metadata?.isNew || !useScene.document.get(node.id)) return
  useViewer.getState().setSelection({ selectedIds: [node.id] })
}
