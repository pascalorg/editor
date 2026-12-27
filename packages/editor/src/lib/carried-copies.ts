import {
  type AnyNode,
  type AnyNodeId,
  carrySceneDraft,
  type HandleEditPlan,
  runAsSingleSceneHistoryStep,
  type SceneMaterial,
  useScene,
} from '@pascal-app/core'
import { useViewer } from '@pascal-app/viewer'
import { nodeWith } from './node-with'

type Changes = Parameters<ReturnType<typeof useScene.getState>['applyNodeChanges']>[0]
type Fields = Record<string, unknown>

/** Copies in hand. The scene draws them, but until they are put down nothing else knows them. */
export type CarriedCopies = {
  /** Puts them down as an edit of them has it: made and moved in the one step being recorded. */
  place(edit?: Partial<HandleEditPlan['changes']>): void
  /** Takes them away again, with all that making them changed. */
  discard(): void
  /** A tool that took them over has put down its own, or put them away. */
  release(): void
}

/** Writes copies, with the materials they bring. */
export function writeCopies(changes: Changes, materials: readonly SceneMaterial[]): void {
  const scene = useScene.getState()
  for (const material of materials) scene.addSceneMaterial(material)
  scene.applyNodeChanges(changes)
}

export function carryCopies(changes: Changes, materials: readonly SceneMaterial[]): CarriedCopies {
  const draft = carrySceneDraft(() => writeCopies(changes, materials))
  return {
    place(edit = {}) {
      const carried = useScene.getState().nodes
      const { selectedIds } = useViewer.getState().selection
      draft.revert()
      const gone = new Set<string>(edit.delete)
      const moved = new Map<string, Fields>()
      for (const { id, data } of edit.update ?? []) moved.set(id, { ...moved.get(id), ...data })
      const own = new Set<string>(changes.create?.map(({ node }) => node.id))
      const copies = (changes.create ?? []).flatMap((entry) => {
        const node = carried[entry.node.id]
        if (!node || gone.has(node.id)) return []
        const placed = nodeWith(node, moved.get(node.id))
        return [{ ...entry, node: placed, parentId: (placed.parentId ?? undefined) as AnyNodeId }]
      })
      const { nodes } = useScene.getState()
      runAsSingleSceneHistoryStep(useScene, () =>
        writeCopies(
          {
            create: [...copies, ...(edit.create ?? [])],
            update: [...moved].flatMap(([id, data]) =>
              !own.has(id) && nodes[id as AnyNodeId]
                ? [{ id: id as AnyNodeId, data: data as Partial<AnyNode> }]
                : [],
            ),
            delete: [...gone].filter((id) => nodes[id as AnyNodeId]) as AnyNodeId[],
          },
          materials,
        ),
      )
      // Taking the copies out of hand took them out of the selection.
      const placed = useScene.getState().nodes
      useViewer
        .getState()
        .setSelection({ selectedIds: selectedIds.filter((id) => placed[id as AnyNodeId]) })
    },
    discard: draft.revert,
    release: draft.end,
  }
}
