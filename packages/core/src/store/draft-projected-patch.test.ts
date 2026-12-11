import { expect, test } from 'bun:test'
import { shelfRecipe } from '../procedural-items/fixtures'
import { ProceduralItemNode } from '../procedural-items/node'
import type { AnyNode } from '../schema'
import { ColumnNode, LevelNode } from '../schema'
import { readSceneSnapshot, type SceneCommit, subscribeSceneCommits } from './history-control'
import { snapshotPatch, snapshotPatchDiagnostics } from './snapshot-patch'
import useScene, { beginSceneHistoryDraft, runSceneHistoryDraftWrite } from './use-scene'

globalThis.requestAnimationFrame ??= () => 0
globalThis.cancelAnimationFrame ??= () => {}
const byKey = (entry: { id?: string; node?: AnyNode }) => entry.id ?? entry.node!.id
const sorted = <T extends { id?: string; node?: AnyNode }>(items: readonly T[] = []) =>
  [...items].sort((a, b) => byKey(a).localeCompare(byKey(b)))
const sortedPatch = ({
  nodeCreates,
  nodeDeletes,
  nodeUpdates,
  childOrders,
  ...rest
}: SceneCommit['patch']) => ({
  ...rest,
  nodeCreates: sorted(nodeCreates),
  nodeDeletes: sorted(nodeDeletes),
  nodeUpdates: sorted(nodeUpdates),
  childOrders: sorted(childOrders),
})

test.each([false, true])(
  'nested adopted and fresh drafts emit complete patches (attachment=%s)',
  (attachment) => {
    const saved = useScene.getState()
    const state = () => useScene.getState()
    const level = LevelNode.parse({ id: 'level_draft_patch' })
    const carried = ColumnNode.parse({ id: 'column_carried_patch', parentId: level.id })
    const host = ProceduralItemNode.parse({
      id: 'procedural-item_host',
      parentId: level.id,
      recipe: shelfRecipe,
    })
    level.children = [carried.id, host.id]
    const nodes = {
      [level.id]: level,
      [carried.id]: carried,
      [host.id]: host as unknown as AnyNode,
    }
    state().setScene(nodes, [level.id])
    const end = beginSceneHistoryDraft(carried.id, state().nodes[carried.id]!)
    const commits: SceneCommit[] = []
    const stop = subscribeSceneCommits((commit) => commits.push(commit))
    try {
      runSceneHistoryDraftWrite(() => state().updateNode(carried.id, { position: [4, 0, 5] }))
      const parentId = attachment ? host.id : level.id
      const metadata = { isNew: true }
      const fresh = ColumnNode.parse({ id: 'column_fresh_patch', parentId, metadata })
      const child = ColumnNode.parse({ id: 'column_child_patch', parentId: fresh.id })
      state().createNodes([
        { node: fresh, parentId },
        { node: child, parentId: fresh.id },
      ])
      if (attachment) state().updateNode(host.id, { attachments: { [fresh.id]: 'top' } } as never)
      commits.length = 0
      const fullDiffs = snapshotPatchDiagnostics.fullDiffs
      state().updateNode(fresh.id, { metadata: {} })
      expect(commits).toHaveLength(1)
      expect(snapshotPatchDiagnostics.fullDiffs).toBe(fullDiffs)
      const before = readSceneSnapshot(commits[0]!.before)
      const after = readSceneSnapshot(commits[0]!.current)
      expect(sortedPatch(commits[0]!.patch)).toEqual(sortedPatch(snapshotPatch(before, after)))
      expect(sortedPatch(commits[0]!.inverse)).toEqual(sortedPatch(snapshotPatch(after, before)))
    } finally {
      stop()
      end()
      useScene.setState(saved, true)
    }
  },
)

test('a fresh draft removed outside a store write stops projecting later document commits', () => {
  const saved = useScene.getState()
  const state = () => useScene.getState()
  const level = LevelNode.parse({ id: 'level_stale_fresh' })
  state().setScene({ [level.id]: level }, [level.id])
  try {
    const meta = { origin: 'local', history: 'record' } as const
    const fresh = ColumnNode.parse({
      id: 'column_stale_fresh',
      parentId: level.id,
      metadata: { isNew: true },
    })
    state().createNode(fresh, level.id)
    useScene.document.transact(meta, (tx) => tx.deleteNode(fresh.id))
    const column = ColumnNode.parse({ id: 'column_stale_kept', parentId: level.id })
    state().createNode(column, level.id)
    useScene.document.transact(meta, (tx) => tx.updateNode(column.id, { height: 3 }))
    // Undo reverts the height only; a stale draft would replay the column's creation too.
    useScene.document.history.undo()
    expect(state().nodes[column.id]).toMatchObject({ id: column.id, height: column.height })
  } finally {
    useScene.setState(saved, true)
  }
})
