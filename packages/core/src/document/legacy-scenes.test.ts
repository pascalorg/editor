import { expect, test } from 'bun:test'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { SceneDocument } from './scene-document'
import type { DocumentPatch } from './types'

const local = { origin: 'local', history: 'record' } as const
const id = (value: string) => value as AnyNodeId
const node = (value: string, parentId: string | null, extra = {}): AnyNode =>
  ({ id: id(value), type: 'item', object: 'node', parentId, ...extra }) as AnyNode
function legacy(): SceneSnapshot {
  return {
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
    installedPlugins: [],
    hasExplicitPluginInstallState: false,
  }
}
const patch = (changes: Partial<DocumentPatch>): DocumentPatch => ({
  nodeCreates: [],
  nodeDeletes: [],
  nodeUpdates: [],
  materialChanges: [],
  ...changes,
})

test('load retains invalid content for inspection and indexes cyclic or missing ancestry', () => {
  const snapshot = legacy()
  const doc = new SceneDocument(snapshot)
  expect(doc.snapshot()).toEqual(snapshot)
  expect(doc.children(id('level_old'))).toEqual(['item_missing'])
  expect(
    doc
      .byLevel(null)
      .map((n) => n.id)
      .sort(),
  ).toEqual(['item_a', 'item_b', 'item_bad', 'item_orphan'])
  expect(doc.byLevel(id('level_old')).map((n) => n.id)).toEqual(['level_old'])
  doc.load(snapshot)
  expect(doc.snapshot()).toEqual(snapshot)
})

test('edits and new children beneath an old cycle replay without hiding its defects', () => {
  const doc = new SceneDocument(legacy())
  const before = doc.snapshot()
  const commit = doc.transact(local, (tx) => {
    tx.updateNode(id('item_bad'), { name: 'Still inspectable' })
    tx.createNode(node('item_new', 'level_old'))
  }).commit!
  expect(doc.children(id('level_old'))).toEqual(['item_missing', 'item_new'])
  expect(doc.get(id('item_bad'))).toMatchObject({ children: null, name: 'Still inspectable' })
  expect(
    doc
      .byLevel(id('level_old'))
      .map((n) => n.id)
      .sort(),
  ).toEqual(['item_new', 'level_old'])
  const after = doc.snapshot()
  const replica = new SceneDocument(before)
  replica.apply(commit.patch, replica.revision(), local)
  expect(replica.snapshot()).toEqual(after)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(after)
})

test('repairs can remove dangling children, reparent an orphan and break an old cycle', () => {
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
  expect(
    doc
      .byLevel(null)
      .map((n) => n.id)
      .sort(),
  ).toEqual(['item_a', 'item_b', 'item_bad', 'item_orphan'])
})

test('deleting a cyclic subtree terminates and preserves other stored defects', () => {
  const doc = new SceneDocument(legacy())
  doc.transact(local, (tx) => tx.deleteNode(id('item_a')))
  expect(Object.keys(doc.snapshot().nodes).sort()).toEqual(['item_bad', 'item_orphan'])
  expect(doc.get(id('item_bad'))).toMatchObject({ children: null })
})

test('undo that would recreate a repaired cycle refuses atomically and retains history', () => {
  const doc = new SceneDocument(legacy())
  doc.transact(local, (tx) => tx.reparentNode(id('item_a'), null))
  const repaired = doc.snapshot(),
    revision = doc.revision()
  expect(() => doc.history.undo()).toThrow('Parent cycle')
  expect(doc.snapshot()).toBe(repaired)
  expect(doc.revision()).toBe(revision)
  expect(doc.history.canUndo()).toBe(true)
  expect(doc.history.canRedo()).toBe(false)
})

test('an invalid baseline does not permit newly introduced cycles or dangling relationships', () => {
  const doc = new SceneDocument(legacy())
  const before = doc.snapshot(),
    revision = doc.revision()
  const invalid: DocumentPatch[] = [
    patch({
      childOrders: [{ id: id('level_old'), children: [id('item_missing'), id('item_absent')] }],
    }),
    patch({ nodeDeletes: [{ node: before.nodes.item_bad!, position: -1 }] }),
    patch({
      nodeUpdates: [{ id: id('item_bad'), data: { parentId: 'item_absent' }, removeFields: [] }],
    }),
  ]
  for (const change of invalid) {
    expect(() => doc.apply(change, doc.revision(), local)).toThrow()
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
  }
  expect(() =>
    doc.transact(local, (tx) =>
      tx.createNodes([{ node: node('item_x', 'item_y') }, { node: node('item_y', 'item_x') }]),
    ),
  ).toThrow('Parent cycle')
  expect(() => doc.transact(local, (tx) => tx.reparentNode(id('item_a'), id('level_old')))).toThrow(
    'Parent cycle',
  )
  expect(doc.snapshot()).toBe(before)
  expect(doc.history.canUndo()).toBe(false)
})
