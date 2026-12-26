import type { AnyNode, AnyNodeId, HandleEditPlan, HandleReadout } from '@pascal-app/core'
import { create } from 'zustand'

/** What the drag under way measures and would add; both views show it. Empty between drags. */
export const useHandleReadout = create<{
  nodeId: AnyNodeId | null
  items: readonly HandleReadout[]
  /** Nodes a release would add, in the dragged node's parent frame. */
  drafts: readonly AnyNode[]
  /** All a release would write, when the drag plans an edit of its own. */
  edit: HandleEditPlan | null
  /**
   * Why the drag stops short of the pointer, or only what else it does (`notice`), and where the
   * pointer is in that frame.
   */
  stop: { reason: string; notice: boolean; at: [number, number, number] } | null
  /** The outline in hand when it is not taken: drawn red by the handles, and by nothing else. */
  refused: { field: string; patch: Partial<AnyNode> } | null
}>(() => ({
  nodeId: null,
  items: [],
  drafts: [],
  edit: null,
  stop: null,
  refused: null,
}))

export const clearHandleReadout = () =>
  useHandleReadout.setState({
    nodeId: null,
    items: [],
    drafts: [],
    edit: null,
    stop: null,
    refused: null,
  })

/** The outline a node's handles stand on while it is refused in the hand. */
export const useRefusedOutline = (nodeId: string | undefined) =>
  useHandleReadout((state) => (nodeId && state.nodeId === nodeId ? state.refused : null))

/** What a person is told of an edit in hand, beside the pointer. */
export function stopOf(
  edit: Pick<HandleEditPlan, 'reason' | 'notice'> | null | undefined,
  at: [number, number, number],
) {
  const lines = [edit?.reason, edit?.notice].filter(Boolean)
  return lines.length ? { reason: lines.join('\n'), notice: !edit?.reason, at } : null
}
