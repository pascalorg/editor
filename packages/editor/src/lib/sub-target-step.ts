import { type AnyNodeId, nodeRegistry, useScene } from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'

const STEPS: Record<string, { right: number; up: number }> = {
  ArrowUp: { right: 0, up: 1 },
  ArrowDown: { right: 0, up: -1 },
  ArrowLeft: { right: -1, up: 0 },
  ArrowRight: { right: 1, up: 0 },
}

/** An arrow key picks the part beside the one picked on the selected node. False without one. */
export function stepSubTarget(key: string): boolean {
  const step = STEPS[key]
  const { selection, selectedSubId } = useViewer.getState()
  const [id] = selection.selectedIds
  if (!step || !id || !selectedSubId || selection.selectedIds.length > 1) return false
  const { nodes } = useScene.getState()
  const node = nodes[id as AnyNodeId]
  const parts = node && nodeRegistry.forNode(node)?.subTarget
  if (!parts?.valid(node as never, selectedSubId, nodes)) return false
  useViewer.getState().setSelection({
    selectedIds: [id],
    selectedSubId: parts.beside(node as never, selectedSubId, step, nodes),
  })
  return true
}
