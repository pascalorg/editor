import { finishSteps } from '../ingress/steps'
import { hasNodeQueries, indexNodeRecordSteps } from '../runtime/node-queries'
import { editRecord } from '../runtime/record-edits'
import type { AnyNode, AnyNodeId } from '../schema'
import { planStableStructureWrites } from '../utils/structure-id'
import type { FloorPlatePreviewCache } from './floor-plates'
import { structureLevelsForChange } from './space-detection'
import type { NodePatch, SceneNodes } from './structure-kernel'

/** What an edit writes, as a placement or a handle plans it. */
type PreviewedEdit = {
  create: readonly { node: AnyNode; parentId?: AnyNodeId }[]
  update: readonly { id: AnyNodeId; data: Partial<AnyNode> }[]
  delete: readonly AnyNodeId[]
}

/**
 * What an edit makes of the rooms, floors and ceilings, on every storey it reaches: the very
 * reconciliation its commit runs, over a copy of the scene that nothing else sees. One preview
 * serves a whole gesture over `nodes`: floors it has already worked out are kept.
 */
export function createStructurePreview(scene: SceneNodes) {
  const nodes = hasNodeQueries(scene) ? scene : finishSteps(indexNodeRecordSteps(scene))
  const floorPreviewCacheByLevel = new Map<string, FloorPlatePreviewCache>()
  return (edit: PreviewedEdit): NodePatch[] => {
    const after = editRecord(nodes as Record<string, AnyNode>)
    const ofParent = (id: string | null | undefined, children: (own: string[]) => string[]) => {
      const parent = id ? after[id] : undefined
      if (parent && 'children' in parent)
        after[parent.id] = { ...parent, children: children(parent.children as string[]) } as AnyNode
    }
    for (const { node, parentId = node.parentId as AnyNodeId } of edit.create) {
      after[node.id] = { ...node, parentId } as AnyNode
      ofParent(parentId, (own) => (own.includes(node.id) ? own : [...own, node.id]))
    }
    for (const { id, data } of edit.update)
      if (after[id]) after[id] = { ...after[id], ...data } as AnyNode
    for (const id of edit.delete) {
      ofParent(after[id]?.parentId, (own) => own.filter((child) => child !== id))
      delete after[id]
    }
    const levelIds = structureLevelsForChange(nodes, after)
    if (!levelIds.length) return []
    return planStableStructureWrites({
      nodes: after,
      previousNodes: nodes,
      levelIds,
      floorPreviewCacheByLevel,
    }).patches
  }
}
