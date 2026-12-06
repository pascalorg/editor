import { expect, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { SceneDocument } from './scene-document'
import type { DocumentPatch } from './types'

const local = { origin: 'local', history: 'record' } as const
const id = (value: string) => value as AnyNodeId
const node = (value: string, parentId: string | null, extra = {}): AnyNode =>
  ({ id: id(value), type: 'item', object: 'node', parentId, ...extra }) as AnyNode
const sorted = (nodes: readonly AnyNode[]) => nodes.map((n) => n.id).sort()
const plugins = {
  ...familyVersionFields(),
  installedPlugins: [],
  hasExplicitPluginInstallState: false,
}
/** A stored scene with a parent cycle, a dangling child, null children and an orphan. */
const legacy = (): SceneSnapshot => ({
  nodes: {
    item_a: node('item_a', 'item_b', { children: ['item_b', 'level_old'] }),
    item_b: node('item_b', 'item_a', { children: ['item_a'] }),
    level_old: node('level_old', 'item_a', { type: 'level', children: ['item_missing'] }),
    item_bad: node('item_bad', null, { children: null, visible: false }),
    item_orphan: node('item_orphan', 'item_missing'),
  },
  rootNodeIds: ['item_bad'],
  collections: {},
  materials: {},
  ...plugins,
})
const changes = { nodeCreates: [], nodeDeletes: [], nodeUpdates: [], materialChanges: [] }
const patch = (extra: Partial<DocumentPatch>) => ({ ...changes, ...extra }) as DocumentPatch
const inNull = ['item_a', 'item_b', 'item_bad', 'item_orphan']

test('loads keep invalid content; edits beneath an old cycle replay without hiding defects', () => {
  const doc = new SceneDocument(legacy())
  const before = doc.snapshot()
  expect(before).toEqual(legacy())
  expect(doc.children(id('level_old'))).toEqual(['item_missing'])
  expect(sorted(doc.byLevel(null))).toEqual(inNull)
  expect(doc.byLevel(id('level_old')).map((n) => n.id)).toEqual(['level_old'])
  doc.load(before)
  expect(doc.snapshot()).toEqual(before)
  const commit = doc.transact(local, (tx) => {
    tx.updateNode(id('item_bad'), { name: 'Still inspectable' })
    tx.createNode(node('item_new', 'level_old'))
  }).commit!
  expect(doc.children(id('level_old'))).toEqual(['item_missing', 'item_new'])
  expect(doc.get(id('item_bad'))).toMatchObject({ children: null, name: 'Still inspectable' })
  expect(sorted(doc.byLevel(id('level_old')))).toEqual(['item_new', 'level_old'])
  const after = doc.snapshot()
  const replica = new SceneDocument(before)
  replica.apply(commit.patch, replica.revision(), local)
  expect(replica.snapshot()).toEqual(after)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(after)
})
test('repairs remove dangling children, reparent orphans and break cycles; deletes terminate', () => {
  const doc = new SceneDocument(legacy())
  doc.transact(local, (tx) => {
    tx.reorderChildren(id('level_old'), [])
    tx.reparentNode(id('item_orphan'), null)
    tx.reparentNode(id('item_a'), null)
    tx.updateNode(id('item_bad'), { children: [] } as Partial<AnyNode>)
  })
  expect(doc.children(id('level_old'))).toEqual([])
  expect(doc.get(id('item_bad'))).toMatchObject({ children: [] })
  expect(doc.roots()).toEqual(['item_bad', 'item_orphan', 'item_a'])
  expect(doc.children(id('item_b'))).toEqual([])
  expect(sorted(doc.byLevel(null))).toEqual(inNull)
  const cyclic = new SceneDocument(legacy())
  cyclic.transact(local, (tx) => tx.deleteNode(id('item_a')))
  expect(Object.keys(cyclic.snapshot().nodes).sort()).toEqual(['item_bad', 'item_orphan'])
  expect(cyclic.get(id('item_bad'))).toMatchObject({ children: null })
})
test('undo that would recreate a repaired cycle refuses atomically and retains history', () => {
  const doc = new SceneDocument(legacy())
  doc.transact(local, (tx) => tx.reparentNode(id('item_a'), null))
  const repaired = doc.snapshot()
  const revision = doc.revision()
  expect(() => doc.history.undo()).toThrow('Parent cycle')
  expect(doc.snapshot()).toBe(repaired)
  expect(doc.revision()).toBe(revision)
  expect([doc.history.canUndo(), doc.history.canRedo()]).toEqual([true, false])
})
test('an invalid baseline does not permit newly introduced cycles or dangling relationships', () => {
  const doc = new SceneDocument(legacy())
  const before = doc.snapshot()
  const revision = doc.revision()
  const absentParent = { id: id('item_bad'), data: { parentId: 'item_absent' }, removeFields: [] }
  for (const change of [
    patch({
      childOrders: [{ id: id('level_old'), children: [id('item_missing'), id('item_absent')] }],
    }),
    patch({ nodeDeletes: [{ node: before.nodes.item_bad!, position: -1 }] }),
    patch({ nodeUpdates: [absentParent] }),
  ]) {
    expect(() => doc.apply(change, doc.revision(), local)).toThrow()
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
  }
  const loop = [{ node: node('item_x', 'item_y') }, { node: node('item_y', 'item_x') }]
  expect(() => doc.transact(local, (tx) => tx.createNodes(loop))).toThrow('Parent cycle')
  const intoCycle = () =>
    doc.transact(local, (tx) => tx.reparentNode(id('item_a'), id('level_old')))
  expect(intoCycle).toThrow('Parent cycle')
  expect(doc.snapshot()).toBe(before)
  expect(doc.history.canUndo()).toBe(false)
})
