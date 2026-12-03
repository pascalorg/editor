import { expect, test } from 'bun:test'
import type { AnyNode } from '../schema'
import { ColumnNode, LevelNode } from '../schema'
import { readSceneSnapshot, type SceneCommit, subscribeSceneCommits } from './history-control'
import { snapshotPatch, snapshotPatchDiagnostics } from './snapshot-patch'
import useScene, { beginSceneHistoryDraft, runSceneHistoryDraftWrite } from './use-scene'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}

function sortedPatch(patch: SceneCommit['patch']) {
  return {
    ...patch,
    nodeCreates: [...patch.nodeCreates].sort((a, b) => a.node.id.localeCompare(b.node.id)),
    nodeDeletes: [...patch.nodeDeletes].sort((a, b) => a.node.id.localeCompare(b.node.id)),
    nodeUpdates: [...patch.nodeUpdates].sort((a, b) => a.id.localeCompare(b.id)),
    childOrders: [...(patch.childOrders ?? [])].sort((a, b) => a.id.localeCompare(b.id)),
  }
}

test.each([false, true])(
  'nested adopted and fresh drafts emit complete patches (attachment=%s)',
  (attachment) => {
    const store = useScene
    const saved = store.getState()
    try {
      const level = LevelNode.parse({ id: 'level_draft_patch' })
      const carried = ColumnNode.parse({ id: 'column_carried_patch', parentId: level.id })
      const host = {
        ...ColumnNode.parse({ parentId: level.id }),
        id: 'procedural-item_host',
        type: 'procedural-item',
        attachments: {},
      } as unknown as AnyNode
      level.children = [carried.id, host.id]
      store
        .getState()
        .setScene({ [level.id]: level, [carried.id]: carried, [host.id]: host }, [level.id])
      const end = beginSceneHistoryDraft(carried.id, store.getState().nodes[carried.id]!)
      const commits: SceneCommit[] = []
      const stop = subscribeSceneCommits((commit) => commits.push(commit))
      try {
        runSceneHistoryDraftWrite(() =>
          store.getState().updateNode(carried.id, { position: [4, 0, 5] }),
        )
        const fresh = ColumnNode.parse({
          id: 'column_fresh_patch',
          parentId: attachment ? host.id : level.id,
          metadata: { isNew: true },
        })
        const child = ColumnNode.parse({ id: 'column_child_patch', parentId: fresh.id })
        store.getState().createNodes([
          { node: fresh, parentId: fresh.parentId! },
          { node: child, parentId: fresh.id },
        ])
        if (attachment)
          store.getState().updateNode(host.id, { attachments: { [fresh.id]: 'top' } } as never)
        commits.length = 0
        const fullDiffs = snapshotPatchDiagnostics.fullDiffs
        store.getState().updateNode(fresh.id, { metadata: {} })
        expect(commits).toHaveLength(1)
        expect(snapshotPatchDiagnostics.fullDiffs).toBe(fullDiffs)
        const commit = commits[0]!
        const before = readSceneSnapshot(commit.before)
        const after = readSceneSnapshot(commit.current)
        expect(sortedPatch(commit.patch)).toEqual(sortedPatch(snapshotPatch(before, after)))
        expect(sortedPatch(commit.inverse)).toEqual(sortedPatch(snapshotPatch(after, before)))
      } finally {
        stop()
        end()
      }
    } finally {
      store.setState(saved, true)
    }
  },
)
