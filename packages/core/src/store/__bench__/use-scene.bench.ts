import { strict as assert } from 'node:assert'
import { type AnyNode, type AnyNodeId, ItemNode, LevelNode } from '../../schema'
import useScene from '../use-scene'

globalThis.requestAnimationFrame = () => 0
globalThis.cancelAnimationFrame = () => {}
const median = (samples: number[]) => samples.sort((a, b) => a - b)[Math.floor(samples.length / 2)]!
for (const count of [1_000, 10_000]) {
  const store = useScene
  const level = LevelNode.parse({ id: 'level_bench' })
  const nodes: Record<AnyNodeId, AnyNode> = { [level.id]: level }
  const asset = { id: 'bench', name: 'Bench', category: 'test', src: '/bench.glb', thumbnail: '' }
  for (let i = 0; i < count; i++) {
    const node = ItemNode.parse({ id: `item_${i}`, parentId: level.id, asset })
    nodes[node.id] = node
    level.children.push(node.id)
  }
  store.setState({ nodes, rootNodeIds: [level.id] })
  store.temporal.getState().clear()
  const samples: number[] = [],
    undos: number[] = []
  const fullDiffs = store.diagnostics.fullDiffs,
    snapshots = store.document.diagnostics.snapshots
  const enumerations = store.document.diagnostics.nodeEnumerations
  const writes = store.document.diagnostics.nodeWrites
  for (let i = 0; i < 160; i++) {
    let start = performance.now()
    store.getState().updateNode('item_500' as AnyNodeId, { name: `Edited ${i}` })
    const edit = performance.now() - start
    start = performance.now()
    store.temporal.getState().undo()
    const undo = performance.now() - start
    if (i >= 40) {
      samples.push(edit)
      undos.push(undo)
    }
  }
  assert.equal(store.diagnostics.fullDiffs, fullDiffs)
  assert.equal(store.document.diagnostics.snapshots, snapshots)
  assert.equal(store.document.diagnostics.nodeWrites - writes, 320)
  assert.equal(store.document.diagnostics.nodeEnumerations, enumerations)
  console.log(
    JSON.stringify({
      nodes: count,
      editMedianMs: median(samples),
      undoMedianMs: median(undos),
      fullDiffs: store.diagnostics.fullDiffs - fullDiffs,
      snapshots: store.document.diagnostics.snapshots - snapshots,
      nodeEnumerations: store.document.diagnostics.nodeEnumerations - enumerations,
      writesPerEditAndUndo: (store.document.diagnostics.nodeWrites - writes) / 160,
    }),
  )
}
