// Run explicitly: bun run src/document/__bench__/scene-document.bench.ts
import type { AnyNode, AnyNodeId } from '../../schema/types'
import type { SceneSnapshot } from '../../store/history-control'
import { SceneDocument } from '../scene-document'

const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!
for (const size of [1_000, 10_000]) {
  const rootId = 'level_bench' as AnyNodeId
  const nodes: SceneSnapshot['nodes'] = {}
  const children: AnyNodeId[] = []
  for (let i = 1; i < size; i++) {
    const id = `item_${i}` as AnyNodeId
    children.push(id)
    nodes[id] = { id, type: 'item', object: 'node', parentId: rootId, name: 'Before' } as AnyNode
  }
  nodes[rootId] = { id: rootId, type: 'level', object: 'node', parentId: null, children } as AnyNode
  const doc = new SceneDocument({
    nodes,
    rootNodeIds: [rootId],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
  const baseline = doc.snapshot()
  const target = children[Math.floor(children.length / 2)]!
  const editTimes: number[] = [],
    undoTimes: number[] = []
  let editWrites = 0,
    undoWrites = 0
  const snapshots = doc.diagnostics.snapshots
  for (let i = 0; i < 250; i++) {
    let writes = doc.diagnostics.nodeWrites
    let start = performance.now()
    const { commit } = doc.transact({ origin: 'local', history: 'record' }, (tx) =>
      tx.updateNode(target, { name: `Edit ${i}` }),
    )
    const editMs = performance.now() - start
    editWrites = doc.diagnostics.nodeWrites - writes
    if (commit?.changedIds.size !== 1 || commit.patch.nodeUpdates.length !== 1 || editWrites !== 1)
      throw new Error('Edit touched more than one node')
    writes = doc.diagnostics.nodeWrites
    start = performance.now()
    doc.history.undo()
    const undoMs = performance.now() - start
    undoWrites = doc.diagnostics.nodeWrites - writes
    if (undoWrites !== 1 || doc.get(target)?.name !== 'Before')
      throw new Error('Undo touched more than one node or failed')
    if (i >= 50) {
      editTimes.push(editMs)
      undoTimes.push(undoMs)
    }
  }
  const untouched = Object.values(baseline.nodes).filter(
    (node) => node.id !== target && doc.get(node.id) === node,
  ).length
  if (untouched !== size - 1 || doc.diagnostics.snapshots !== snapshots)
    throw new Error('Unchanged nodes were copied or a snapshot was materialized')
  console.log(
    JSON.stringify({
      nodes: size,
      samples: editTimes.length,
      editMedianMs: median(editTimes),
      undoMedianMs: median(undoTimes),
      editNodeWrites: editWrites,
      undoNodeWrites: undoWrites,
      unchangedNodeIdentities: untouched,
      snapshotsDuringEdits: doc.diagnostics.snapshots - snapshots,
    }),
  )
}
