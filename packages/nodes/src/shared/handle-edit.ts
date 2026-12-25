import type { AnyNode, AnyNodeId, HandleEditPlan } from '@pascal-app/core'

export type NodeUpdates = HandleEditPlan['changes']['update']

/** The edit a grip shows and a release writes: what changes, what it adds, and why it may not. */
export const handleEdit = (
  update: NodeUpdates,
  added: readonly AnyNode[] = [],
  refusal: string | null = null,
): HandleEditPlan => ({
  changes: {
    create: added.map((node) => ({ node, parentId: node.parentId as AnyNodeId })),
    update,
    delete: [],
  },
  writes: update.map(({ id, data }) => [id, data] as const),
  drafts: added,
  reason: refusal,
  refused: !!refusal,
})
