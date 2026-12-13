// Run explicitly: bun run src/document/__bench__/scene-document.bench.ts
import type { AnyNode, AnyNodeId } from '../../schema/types'
import type { SceneSnapshot } from '../../store/history-control'
import { SceneDocument } from '../scene-document'
import type { DocumentTx } from '../types'

const local = { origin: 'local', history: 'record' } as const
const id = (value: string) => value as AnyNodeId
const median = (times: number[]) => [...times].sort((a, b) => a - b)[Math.floor(times.length / 2)]!
const root = id('level_bench')
const node = (value: string, parentId: AnyNodeId | null = root): AnyNode =>
  ({ id: id(value), type: 'item', object: 'node', parentId, name: 'Before' }) as AnyNode
function fixture(size: number): SceneDocument {
  const nodes: SceneSnapshot['nodes'] = {},
    children: AnyNodeId[] = []
  for (let i = 0; i < size; i++) {
    const item = node(`item_${i}`)
    nodes[item.id] = item
    children.push(item.id)
  }
  nodes[root] = { id: root, type: 'level', object: 'node', parentId: null, children } as AnyNode
  return new SceneDocument({
    nodes,
    rootNodeIds: [root],
    collections: {},
    materials: {},
    installedPlugins: [],
  })
}
for (const size of [1000, 10000]) {
  const doc = fixture(size),
    target = id(`item_${Math.floor(size / 2)}`),
    untouched = doc.get(id('item_0'))
  const operations: Record<string, (tx: DocumentTx) => void> = {
    edit: (tx) => tx.updateNode(target, { name: 'Edited' }),
    create: (tx) => tx.createNode(node('item_new'), root, Math.floor(size / 2)),
    delete: (tx) => tx.deleteNode(target),
    reparent: (tx) => tx.reparentNode(target, null),
  }
  for (const [operation, run] of Object.entries(operations)) {
    const times: number[] = [],
      undos: number[] = []
    let nodeWrites = 0,
      orderWrites = 0,
      validations = 0,
      undoValidations = 0,
      patchBytes = 0
    const snapshots = doc.diagnostics.snapshots
    for (let i = 0; i < 150; i++) {
      const before = { ...doc.diagnostics }
      let start = performance.now()
      const commit = doc.transact(local, run).commit!
      const elapsed = performance.now() - start
      nodeWrites = doc.diagnostics.nodeWrites - before.nodeWrites
      orderWrites = doc.diagnostics.orderWrites - before.orderWrites
      validations = doc.diagnostics.validations - before.validations
      if (i === 149)
        patchBytes = JSON.stringify(commit.patch).length + JSON.stringify(commit.inverse).length
      const undoBefore = doc.diagnostics.validations
      start = performance.now()
      doc.history.undo()
      const undo = performance.now() - start
      undoValidations = doc.diagnostics.validations - undoBefore
      if (i >= 30) {
        times.push(elapsed)
        undos.push(undo)
      }
    }
    if (doc.diagnostics.snapshots !== snapshots || doc.get(id('item_0')) !== untouched)
      throw new Error('Unexpected snapshot or untouched node copy')
    if (validations > 3 || undoValidations > 3 || nodeWrites > 2 || orderWrites > 3)
      throw new Error('Structural edit walked unrelated siblings')
    console.log(
      JSON.stringify({
        siblings: size,
        operation,
        medianMs: median(times),
        undoMedianMs: median(undos),
        nodeWrites,
        orderWrites,
        validations,
        undoValidations,
        patchBytes,
        snapshots: doc.diagnostics.snapshots - snapshots,
      }),
    )
  }
  for (const count of [500, 2000]) {
    const ops = Array.from({ length: count }, (_, i) => ({ node: node(`item_batch${i}`) }))
    const times: number[] = [],
      undos: number[] = []
    let validations = 0,
      nodeWrites = 0,
      orderWrites = 0
    const snapshots = doc.diagnostics.snapshots
    for (let i = 0; i < 15; i++) {
      const before = { ...doc.diagnostics }
      let start = performance.now()
      doc.transact(local, (tx) => tx.createNodes(ops))
      const elapsed = performance.now() - start
      validations = doc.diagnostics.validations - before.validations
      nodeWrites = doc.diagnostics.nodeWrites - before.nodeWrites
      orderWrites = doc.diagnostics.orderWrites - before.orderWrites
      start = performance.now()
      doc.history.undo()
      const undo = performance.now() - start
      if (i >= 3) {
        times.push(elapsed)
        undos.push(undo)
      }
    }
    if (validations > count + 1 || nodeWrites !== count || orderWrites > count)
      throw new Error('Batch visited unrelated siblings or repeatedly rewrote the parent')
    if (doc.diagnostics.snapshots !== snapshots) throw new Error('Batch materialized a snapshot')
    console.log(
      JSON.stringify({
        siblings: size,
        operation: 'createNodes',
        count,
        medianMs: median(times),
        undoMedianMs: median(undos),
        nodeWrites,
        orderWrites,
        validations,
        snapshots: doc.diagnostics.snapshots - snapshots,
      }),
    )
  }
}

if (process.argv.includes('--scale')) await import('./scale.bench')
