import type { AnyNode, AnyNodeId } from '../schema'
import { canopyReconciliation, segmentReconciliation } from '../systems/roof/roof-reconciliation'
import { nodeRegistry } from './registry'

export type ReconciliationDraft = {
  nodes: Record<AnyNodeId, AnyNode>
  roots: AnyNodeId[]
  dirty: Set<AnyNodeId>
  deleted: Set<AnyNodeId>
  preview?: { unsettledIds: Set<AnyNodeId>; regeneratedHostIds: Set<AnyNodeId> }
}
type Work = (draft: ReconciliationDraft) => void
export type BatchReconciler = {
  plan(change: {
    nodes: Readonly<Record<string, AnyNode>>
    before?: AnyNode
    after?: AnyNode
    data?: Partial<AnyNode>
    defer: (key: string, work: Work) => void
  }): void
}

// The same implementations run in detached writers without the render plugin.
const headless = (): Record<string, BatchReconciler> => ({
  'roof-segment': segmentReconciliation,
  'lean-to-extension': canopyReconciliation,
})
export function reconciliationBatch() {
  const work = new Map<string, Work>()
  const defer = (key: string, run: Work) => work.set(key, run)
  return {
    plan(
      nodes: Record<AnyNodeId, AnyNode>,
      before?: AnyNode,
      after?: AnyNode,
      data?: Partial<AnyNode>,
    ) {
      const node = after ?? before
      if (!node) return
      const reconcile = nodeRegistry.forNode(node)?.reconcileUpdate ?? headless()[node.type]
      if (typeof reconcile === 'object') reconcile.plan({ nodes, before, after, data, defer })
    },
    flush(draft: ReconciliationDraft) {
      for (const run of work.values()) run(draft)
    },
  }
}
