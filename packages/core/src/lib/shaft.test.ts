import { expect, test } from 'bun:test'
import { cutFloorOpening } from '../commands/structure/floor-opening'
import { SceneDocument } from '../document/scene-document'
import { verticalLevelIndexes } from '../intent/level-index'
import { builtinEditRules } from '../registry/builtin-edit-rules'
import { registerEditRule } from '../registry/edit-rules'
import { BuildingNode, CeilingNode, FloorOpeningNode, LevelNode, SlabNode } from '../schema'
import { cloneSceneGraph } from '../utils/clone-scene-graph'
import { reconcileSceneStructure } from './structure-reconcile'

const local = { origin: 'local' as const }
const polygon = [
  [0, 0],
  [4, 0],
  [4, 4],
  [0, 4],
]
const building = BuildingNode.parse({})
const storey = (level: number) => {
  const row = LevelNode.parse({ parentId: building.id, level, height: 3 })
  const host = { parentId: row.id, polygon }
  return [
    row,
    SlabNode.parse(host),
    SlabNode.parse({ ...host, elevation: 0.25 }),
    CeilingNode.parse({ ...host, height: 2.7 }),
  ] as const
}
const lower = storey(0),
  upper = storey(2),
  middle = storey(1)
const binding = (target: string) => ({ target, feature: 'elevation', offset: 0 })
test('one shaft cuts both plates, follows intermediate storeys and restores all hosts in one undo', () => {
  const releases = builtinEditRules.map(registerEditRule)
  try {
    const doc = new SceneDocument()
    const create = (rows: readonly (typeof building | (typeof lower)[number])[]) =>
      doc.transact(local, (tx) => tx.createNodes(rows.map((node) => ({ node }))))
    create([building, ...lower, ...upper])
    const plan = cutFloorOpening(doc.retainedView().nodes, {
      base: binding(lower[0].id),
      top: binding(upper[0].id),
      rect: { x: 1, z: 1, width: 1, depth: 1 },
      mintId: () => 'floor-opening_shaft',
    })
    const change = plan.changes[0]!
    if (change.op !== 'create') throw Error('Expected opening')
    const shaft = FloorOpeningNode.parse(change.node)
    const before = doc.snapshot()
    doc.transact(local, (tx) => tx.createNode(shaft))
    const counts = (row: typeof lower) =>
      row.slice(1).map((node) => (doc.get(node.id) as SlabNode).holes.length)
    expect(counts(lower)).toEqual([0, 0, 1])
    expect(counts(upper)).toEqual([1, 1, 0])
    doc.history.undo()
    expect(doc.snapshot()).toEqual(before)
    doc.history.redo()
    create(middle)
    expect(counts(middle)).toEqual([1, 1, 1])
    expect(
      verticalLevelIndexes(doc.retainedView().nodes).crossedLevels.get(middle[0].id)?.has(shaft.id),
    ).toBe(true)
    const snapshot = doc.snapshot()
    doc.transact(local, (tx) => tx.deleteNode(upper[0].id))
    expect(counts(middle)).toEqual([1, 1, 1])
    expect((doc.get(shaft.id) as FloorOpeningNode).top?.target).toEqual(lower[0].id)
    doc.history.undo()
    expect(doc.snapshot()).toEqual(snapshot)
    const copy = cloneSceneGraph(snapshot)
    const cloned = Object.values(copy.nodes).find((n) => n.type === 'floor-opening')!
    expect(cloned.top?.target).not.toEqual(upper[0].id)
    expect(copy.nodes[cloned.top!.target]?.type).toBe('level')
    const loaded = reconcileSceneStructure({
      nodes: JSON.parse(JSON.stringify(snapshot.nodes)),
      mintId: () => {
        throw Error('unexpected new node')
      },
    })
    expect((loaded.nodes[middle[1].id] as SlabNode).holes).toEqual(
      (doc.get(middle[1].id) as SlabNode).holes,
    )
    doc.transact(local, (tx) => tx.updateNode(middle[0].id, { level: 3 }))
    expect(counts(middle)).toEqual([0, 0, 0])
    doc.history.undo()
    expect(doc.snapshot()).toEqual(snapshot)
    doc.transact(local, (tx) => tx.updateNode(shaft.id, { top: { ...shaft.top!, offset: -1 } }))
    expect(counts(upper)).toEqual([0, 0, 0])
    expect(counts(middle)).toEqual([1, 1, 0])
    doc.transact(local, (tx) => tx.updateNode(middle[0].id, { height: 4.5 }))
    expect(counts(middle)).toEqual([1, 1, 1])
    doc.history.undo()
    doc.transact(local, (tx) => tx.deleteNode(middle[0].id))
    expect(counts(lower)).toEqual([0, 0, 0])
    doc.history.undo()
    expect(counts(middle)).toEqual([1, 1, 0])
    doc.transact(local, (tx) => tx.deleteNode(shaft.id))
    expect(counts(middle)).toEqual([0, 0, 0])
  } finally {
    for (const release of releases) release()
  }
})
