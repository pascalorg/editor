import { describe, expect, test } from 'bun:test'
import { queryNodes } from '../runtime/node-queries'
import type { SceneMaterial } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { RevisionConflictError, SceneDocument } from './scene-document'
import type { CommitMeta, DocumentCommit, DocumentPatch, DocumentTx } from './types'

const local: CommitMeta = { origin: 'local', history: 'record' }
const id = (value: string) => value as AnyNodeId
const node = (value: string, type = 'item', parentId: string | null = null, extra = {}): AnyNode =>
  ({
    id: id(value),
    type,
    object: 'node',
    parentId,
    ...extra,
  }) as AnyNode
const empty = (): SceneSnapshot => ({
  nodes: {},
  rootNodeIds: [],
  collections: {},
  materials: {},
  installedPlugins: [],
  hasExplicitPluginInstallState: false,
})
const patch = (extra: Partial<DocumentPatch>): DocumentPatch => ({
  nodeCreates: [],
  nodeDeletes: [],
  nodeUpdates: [],
  materialChanges: [],
  ...extra,
})
function fixture(): SceneDocument {
  const doc = new SceneDocument()
  doc.transact(local, (tx) =>
    tx.createNodes([
      { node: node('level_a', 'level', null, { children: [] }) },
      { node: node('level_b', 'level', null, { children: [] }) },
      { node: node('item_a', 'item', 'level_a', { name: 'A', children: [], collectionIds: [] }) },
      { node: node('item_b', 'item', 'level_a', { name: 'B', children: [], collectionIds: [] }) },
      { node: node('wall_a', 'wall', 'level_b', { name: 'Wall', children: [] }) },
    ]),
  )
  doc.history.clear()
  return doc
}
function exactReplay(doc: SceneDocument, edit: (tx: DocumentTx) => void): DocumentCommit {
  const before = doc.snapshot()
  const commit = doc.transact(local, edit).commit!
  expect(commit).not.toBeNull()
  const after = doc.snapshot()
  const copy = new SceneDocument(before)
  copy.apply(commit.patch, copy.revision(), local)
  expect(copy.snapshot()).toEqual(after)
  copy.apply(commit.inverse, copy.revision(), local)
  expect(copy.snapshot()).toEqual(before)
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(after)
  return commit
}

describe('transactions and settlers', () => {
  test('rolls every document part back without a revision, notification or history entry', () => {
    const doc = fixture(),
      before = doc.snapshot(),
      revision = doc.revision()
    let notifications = 0
    doc.subscribe(() => notifications++)
    expect(() =>
      doc.transact(local, (tx) => {
        tx.updateNode(id('item_a'), { name: 'changed' })
        tx.reparentNode(id('item_b'), id('level_b'))
        tx.createCollection('New', [id('item_a')])
        tx.addSceneMaterial({ id: 'mat_a', name: 'Paint', material: {} } as SceneMaterial)
        tx.setInstalledPlugins(['example:one'], { explicit: true })
        throw new Error('abort')
      }),
    ).toThrow('abort')
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
    expect(doc.history.canUndo()).toBe(false)
    expect(notifications).toBe(0)
    expect(
      doc
        .byLevel(id('level_a'))
        .map((n) => n.id)
        .sort(),
    ).toEqual(['item_a', 'item_b', 'level_a'])
    expect(doc.byCollection('collection_missing')).toEqual([])
  })
  test('nested transactions fold into one outer commit and retain outer metadata', () => {
    const doc = fixture(),
      commits: DocumentCommit[] = []
    doc.subscribe((commit) => commits.push(commit))
    const result = doc.transact({ ...local, label: 'outer', author: 'agent' }, (tx) => {
      tx.updateNode(id('item_a'), { name: 'first' })
      const nested = doc.transact({ origin: 'host', history: 'ignore' }, (inner) => {
        expect(inner.get(id('item_a'))?.name).toBe('first')
        inner.updateNode(id('item_b'), { name: 'second' })
        return 7
      })
      expect(nested).toEqual({ result: 7, commit: null })
      return 42
    })
    expect(result.result).toBe(42)
    expect(commits).toHaveLength(1)
    expect(commits[0]).toMatchObject({ origin: 'local', author: 'agent', label: 'outer' })
    expect([...commits[0]!.changedIds].sort()).toEqual(['item_a', 'item_b'])
    doc.history.undo()
    expect(doc.get(id('item_a'))?.name).toBe('A')
    expect(doc.get(id('item_b'))?.name).toBe('B')
  })
  test('a caught nested failure still aborts the outer transaction', () => {
    const doc = fixture(),
      before = doc.snapshot()
    expect(() =>
      doc.transact(local, (tx) => {
        tx.updateNode(id('item_a'), { name: 'outside' })
        try {
          doc.transact(local, (inner) => {
            inner.deleteNode(id('item_b'))
            throw new Error('nested failure')
          })
        } catch {
          /* The outer transaction remains failed. */
        }
      }),
    ).toThrow('nested failure')
    expect(doc.snapshot()).toBe(before)
  })
  test('settlers converge before notifications and derived writes share undo', () => {
    const doc = fixture()
    const removeFirst = doc.registerSettler((_commit, tx) => {
      if (tx.get(id('item_b'))?.name === 'derived') tx.updateNode(id('wall_a'), { name: 'settled' })
    })
    const removeSecond = doc.registerSettler((_commit, tx) => {
      if (tx.get(id('item_a'))?.name === 'edited') tx.updateNode(id('item_b'), { name: 'derived' })
    })
    let notifications = 0
    const observed: (string | undefined)[] = []
    const unsubscribe = doc.subscribe(() => {
      notifications++
      observed.push(doc.get(id('wall_a'))?.name)
    })
    const commit = doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'edited' }))
      .commit!
    expect(notifications).toBe(1)
    expect(observed).toEqual(['settled'])
    unsubscribe()
    expect(commit.changedIds.size).toBe(3)
    removeFirst()
    removeSecond()
    doc.history.undo()
    expect(doc.get(id('wall_a'))?.name).toBe('Wall')
    expect(doc.get(id('item_b'))?.name).toBe('B')
  })
  test('settler failure and oscillation roll back', () => {
    for (const oscillate of [false, true]) {
      const doc = fixture(),
        before = doc.snapshot()
      doc.registerSettler((_commit, tx) => {
        tx.updateNode(id('item_b'), { name: tx.get(id('item_b'))?.name === 'B' ? 'C' : 'B' })
        if (!oscillate) throw new Error('settler failed')
      })
      expect(() =>
        doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'changed' })),
      ).toThrow()
      expect(doc.snapshot()).toBe(before)
      expect(doc.history.canUndo()).toBe(false)
    }
  })
  test('no-op writes preserve the cached snapshot, revision and history', () => {
    const doc = fixture(),
      before = doc.snapshot(),
      revision = doc.revision()
    expect(
      doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'A' })).commit,
    ).toBeNull()
    expect(
      doc.transact(local, (tx) => {
        tx.updateNode(id('item_a'), { name: 'temporary' })
        tx.updateNode(id('item_a'), { name: 'A' })
      }).commit,
    ).toBeNull()
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
    expect(doc.history.canUndo()).toBe(false)
  })
  test('async callbacks and escaped transaction handles cannot mutate the document', () => {
    const doc = fixture(),
      before = doc.snapshot()
    let escaped!: DocumentTx
    expect(() =>
      doc.transact(local, (tx) => {
        escaped = tx
        tx.updateNode(id('item_a'), { name: 'changed' })
        return Promise.resolve()
      }),
    ).toThrow('synchronous')
    expect(() => escaped.deleteNode(id('item_a'))).toThrow('no longer active')
    expect(doc.snapshot()).toBe(before)
  })
})

describe('exact patch and inverse replay', () => {
  test('create, unknown fields and nested payloads', () => {
    exactReplay(fixture(), (tx) =>
      tx.createNode(
        node('item_new', 'item', 'level_a', { pluginPayload: { x: [1, null] } }),
        undefined,
        1,
      ),
    )
  })
  test('update and removal distinguish null, absence and explicit undefined', () => {
    const doc = fixture()
    const commit = exactReplay(doc, (tx) =>
      tx.updateNode(
        id('item_a'),
        {
          metadata: { nullable: null },
          pluginValue: null,
          explicitUndefined: undefined,
        } as Partial<AnyNode>,
        ['name'],
      ),
    )
    const update = commit.patch.nodeUpdates.find((change) => change.id === 'item_a')!
    expect(update.removeFields).toContain('name')
    expect(Object.hasOwn(update.data, 'pluginValue')).toBe(true)
    expect(Object.hasOwn(update.data, 'explicitUndefined')).toBe(true)
    expect(doc.get(id('item_a'))).not.toHaveProperty('name')
    expect(doc.get(id('item_a'))).toHaveProperty('pluginValue', null)
  })
  test('subtree deletion and collection membership', () => {
    const doc = fixture()
    doc.transact(local, (tx) => tx.createCollection('Items', [id('item_a'), id('item_b')]))
    exactReplay(doc, (tx) => tx.deleteNode(id('level_a')))
    expect(doc.byKind('item')).toEqual([])
  })
  test('reparent, root reorder and child reorder', () => {
    exactReplay(fixture(), (tx) => tx.reparentNode(id('item_a'), id('level_b'), 0))
    exactReplay(fixture(), (tx) => tx.reorderRoots([id('level_b'), id('level_a')]))
    exactReplay(fixture(), (tx) => tx.reorderChildren(id('level_a'), [id('item_b'), id('item_a')]))
  })
  test('root to child, child to root and delete/recreate the same id', () => {
    exactReplay(fixture(), (tx) => tx.reparentNode(id('item_a'), null, 1))
    exactReplay(fixture(), (tx) => tx.reparentNode(id('level_a'), id('level_b')))
    exactReplay(fixture(), (tx) => {
      tx.deleteNode(id('item_a'))
      tx.createNode(node('item_a', 'wall', 'level_b', { name: 'replacement' }))
    })
  })
  test('collections, materials and explicit plugin install state', () => {
    const doc = fixture()
    exactReplay(doc, (tx) => {
      tx.setCollection({ id: 'collection_a', name: 'Objects', nodeIds: [id('item_a')] })
      tx.addSceneMaterial({
        id: 'mat_a',
        name: 'Paint',
        material: { color: '#abcdef' },
      } as SceneMaterial)
      tx.setInstalledPlugins(['example:one', 'example:two'], { explicit: true })
    })
    exactReplay(doc, (tx) => {
      tx.updateCollection('collection_a', { name: 'Renamed', nodeIds: [id('item_b')] })
      tx.updateSceneMaterial('mat_a', { name: 'New paint' })
      tx.setInstalledPlugins([], { explicit: false })
    })
    exactReplay(doc, (tx) => {
      tx.deleteCollection('collection_a')
      tx.removeSceneMaterial('mat_a')
    })
  })
  test('explicit childOrders and legacy plugin changes are accepted', () => {
    const doc = fixture(),
      before = doc.snapshot()
    const commit = doc.apply(
      patch({
        childOrders: [{ id: id('level_a'), children: [id('item_b'), id('item_a')] }],
        pluginChanges: [{ id: 'example:one', installed: true }],
      }),
      doc.revision(),
      local,
    )!
    expect(doc.children(id('level_a'))).toEqual([id('item_b'), id('item_a')])
    expect(doc.installedPlugins()).toEqual(['example:one'])
    doc.apply(commit.inverse, doc.revision(), local)
    expect(doc.snapshot()).toEqual(before)
  })
})

describe('conflicts, validation and ownership', () => {
  test('stale sequence and epoch conflicts reject atomically before any writes', () => {
    const doc = fixture(),
      base = doc.revision()
    const commit = doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'changed' }))
      .commit!
    const before = doc.snapshot(),
      writes = doc.diagnostics.nodeWrites
    for (const revision of [base, { ...doc.revision(), epoch: 'wrong' }]) {
      expect(() => doc.apply(commit.inverse, revision, local)).toThrow(RevisionConflictError)
      expect(doc.snapshot()).toBe(before)
      expect(doc.diagnostics.nodeWrites).toBe(writes)
    }
  })
  test('invalid later patch writes roll back earlier writes and indexes', () => {
    const doc = fixture(),
      before = doc.snapshot(),
      revision = doc.revision()
    expect(() =>
      doc.apply(
        patch({
          nodeUpdates: [
            { id: id('item_a'), data: { name: 'changed' }, removeFields: [] },
            { id: id('item_missing'), data: {}, removeFields: [] },
          ],
        }),
        revision,
        local,
      ),
    ).toThrow('Missing node')
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
    expect(doc.history.canUndo()).toBe(false)
  })
  test('cycles, orphaned children and duplicate orders reject atomically', () => {
    const doc = fixture(),
      before = doc.snapshot()
    for (const edit of [
      (tx: DocumentTx) => tx.reparentNode(id('level_a'), id('item_a')),
      (tx: DocumentTx) => tx.reorderChildren(id('level_a'), [id('item_a'), id('item_a')]),
      (tx: DocumentTx) => tx.reorderRoots([id('level_a')]),
      (tx: DocumentTx) => tx.updateNode(id('item_a'), { parentId: 'missing' }),
    ]) {
      expect(() => doc.transact(local, edit)).toThrow()
      expect(doc.snapshot()).toBe(before)
    }
  })
  test('inputs and cached snapshots cannot mutate the owned document', () => {
    const doc = fixture(),
      before = doc.snapshot()
    const payload = { nested: [1, 2] }
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { metadata: payload }))
    payload.nested.push(3)
    expect(doc.get(id('item_a'))?.metadata).toEqual({ nested: [1, 2] })
    expect(() => {
      doc.get(id('item_a'))!.name = 'outside'
    }).toThrow()
    expect(() => {
      doc.snapshot().rootNodeIds.push(id('item_a'))
    }).toThrow()
    expect(before.nodes[id('item_a')]?.name).toBe('A')
    expect(doc.snapshot()).toBe(doc.snapshot())
  })
  test('load runs explicit migrations once, skips settlers, resets epoch and clears history', () => {
    let migrations = 0,
      settlements = 0
    const doc = new SceneDocument(undefined, {
      migrations: [
        (snapshot) => {
          migrations++
          return snapshot
        },
      ],
    })
    doc.registerSettler(() => {
      settlements++
    })
    const snapshot = fixture().snapshot(),
      oldRevision = doc.revision()
    const commit = doc.load(snapshot)
    expect(commit.origin).toBe('load')
    expect(doc.revision().epoch).not.toBe(oldRevision.epoch)
    expect(migrations).toBe(1)
    expect(settlements).toBe(0)
    const edit = doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'changed' }))
      .commit!
    doc.history.undo()
    doc.history.redo()
    expect(migrations).toBe(1)
    expect(settlements).toBe(1)
    doc.apply(edit.inverse, doc.revision(), local)
    expect(migrations).toBe(1)
    expect(settlements).toBe(1)
    doc.load(empty())
    expect(doc.history.canUndo()).toBe(false)
    expect(doc.history.canRedo()).toBe(false)
    expect(doc.byKind('item')).toEqual([])
  })
})

describe('history, subscriptions and previews', () => {
  test('history retains the latest 50 entries', () => {
    const doc = fixture()
    for (let i = 1; i <= 55; i++)
      doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: String(i) }))
    let undone = 0
    while (doc.history.canUndo()) {
      doc.history.undo()
      undone++
    }
    expect(undone).toBe(50)
    expect(doc.get(id('item_a'))?.name).toBe('5')
    let redone = 0
    while (doc.history.canRedo()) {
      doc.history.redo()
      redone++
    }
    expect(redone).toBe(50)
    expect(doc.get(id('item_a'))?.name).toBe('55')
  })
  test('nested pause/resume and ignore omit history and preserve redo', () => {
    const doc = fixture()
    doc.history.pause()
    doc.history.pause()
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'paused' }))
    doc.history.resume()
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'still paused' }))
    expect(doc.history.canUndo()).toBe(false)
    doc.history.resume()
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'recorded' }))
    doc.history.undo()
    expect(doc.get(id('item_a'))?.name).toBe('still paused')
    doc.transact({ ...local, history: 'ignore' }, (tx) =>
      tx.updateNode(id('item_b'), { name: 'ignored' }),
    )
    expect(doc.history.canRedo()).toBe(true)
    expect(doc.history.canUndo()).toBe(false)
  })
  test('co-owned gestures undo and redo as one commit, without absorbing later gestures', () => {
    const doc = fixture(),
      before = doc.snapshot()
    const endA = doc.history.beginGesture('drag'),
      endB = doc.history.beginGesture('drag')
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'one' }))
    endA()
    endA()
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'two' }))
    doc.transact(local, (tx) => tx.updateNode(id('item_b'), { name: 'three' }))
    endB()
    const after = doc.snapshot()
    let commits = 0
    doc.subscribe(() => commits++)
    doc.history.undo()
    expect(commits).toBe(1)
    expect(doc.snapshot()).toEqual(before)
    expect(doc.history.canUndo()).toBe(false)
    doc.history.redo()
    expect(commits).toBe(2)
    expect(doc.snapshot()).toEqual(after)
    const endC = doc.history.beginGesture('drag')
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'next gesture' }))
    endC()
    doc.history.undo()
    expect(doc.snapshot()).toEqual(after)
    expect(doc.history.canUndo()).toBe(true)
  })
  test('subscribers receive only matching changes, including deleted nodes and old/new kinds', () => {
    const doc = fixture()
    let all = 0,
      a = 0,
      b = 0,
      item = 0,
      wall = 0
    const off = doc.subscribe(() => all++)
    doc.subscribeNode(id('item_a'), () => a++)
    doc.subscribeNode(id('item_b'), () => b++)
    doc.subscribeKind('item', () => item++)
    doc.subscribeKind('wall', () => wall++)
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'changed' }))
    expect([all, a, b, item, wall]).toEqual([1, 1, 0, 1, 0])
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { type: 'wall' } as Partial<AnyNode>))
    expect([all, a, b, item, wall]).toEqual([2, 2, 0, 2, 1])
    let deleted: AnyNode | undefined = doc.get(id('item_a'))
    doc.subscribeNode(id('item_a'), (node) => {
      deleted = node
    })
    off()
    doc.transact(local, (tx) => tx.deleteNode(id('item_a')))
    expect(deleted).toBeUndefined()
    expect(all).toBe(2)
  })
  test('transient owners are isolated from the document, history and each other', () => {
    const doc = fixture(),
      before = doc.snapshot(),
      revision = doc.revision()
    let documentEvents = 0,
      previewEvents = 0
    doc.subscribe(() => documentEvents++)
    const off = doc.transient.subscribe(() => previewEvents++)
    doc.transient.publish('drag', { transforms: { item_a: { position: [1, 2, 3], rotation: 1 } } })
    doc.transient.publish('draft', { draftNodes: [node('item_draft')] })
    doc.transient.publish('drag', { overrides: { item_a: { name: 'preview' } } })
    doc.transient.clear('drag')
    doc.transient.clear('absent')
    expect(doc.transient.read('draft')?.draftNodes).toHaveLength(1)
    expect(doc.transient.read('drag')).toBeUndefined()
    expect(doc.get(id('item_draft'))).toBeUndefined()
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
    expect(doc.history.canUndo()).toBe(false)
    expect(documentEvents).toBe(0)
    expect(previewEvents).toBe(4)
    off()
    doc.transient.clear('draft')
    expect(previewEvents).toBe(4)
    doc.dispose()
    expect(() => doc.transient.publish('drag', {})).toThrow('disposed')
    expect(() => doc.transact(local, () => {})).toThrow('disposed')
  })
})

function checkIndexes(doc: SceneDocument): void {
  const snapshot = doc.snapshot(),
    nodes = Object.values(snapshot.nodes)
  const ids = (values: readonly AnyNode[]) => values.map((n) => n.id).sort()
  const levelOf = (node: AnyNode): AnyNodeId | null => {
    let current: AnyNode | undefined = node
    while (current && current.type !== 'level')
      current = snapshot.nodes[current.parentId as AnyNodeId]
    return current?.id ?? null
  }
  for (const kind of ['item', 'wall', 'level'])
    expect(ids(doc.byKind(kind))).toEqual(ids(nodes.filter((n) => n.type === kind)))
  for (const parent of [null, ...nodes.map((n) => n.id)]) {
    expect(ids(doc.byParent(parent))).toEqual(ids(nodes.filter((n) => n.parentId === parent)))
    expect(ids(doc.byLevel(parent))).toEqual(ids(nodes.filter((n) => levelOf(n) === parent)))
    expect(ids(doc.query({ parentId: parent, type: ['item', 'wall'] }))).toEqual(
      ids(nodes.filter((n) => n.parentId === parent && n.type !== 'level')),
    )
  }
  for (const collection of Object.values(snapshot.collections))
    expect(ids(doc.byCollection(collection.id))).toEqual([...collection.nodeIds].sort())
  expect(doc.roots().slice().sort()).toEqual(ids(nodes.filter((n) => n.parentId === null)))
}
test('indexes match a full reference scan through deterministic random edits, rollbacks, undo and redo', () => {
  const doc = fixture()
  let seed = 12345
  const random = (count: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
    return seed % count
  }
  for (let step = 0; step < 300; step++) {
    const items = doc.query({ type: ['item', 'wall'] })
    const target = items[random(items.length)]
    const action = random(9)
    if (action === 7 && doc.history.canUndo()) doc.history.undo()
    else if (action === 8 && doc.history.canRedo()) doc.history.redo()
    else
      doc.transact(local, (tx) => {
        if (!target || action === 0)
          tx.createNode(
            node(`item_random${step}`, 'item', random(2) ? 'level_a' : 'level_b', { children: [] }),
          )
        else if (action === 1)
          tx.updateNode(target.id, {
            type: target.type === 'item' ? 'wall' : 'item',
          } as Partial<AnyNode>)
        else if (action === 2) tx.reparentNode(target.id, id(random(2) ? 'level_a' : 'level_b'))
        else if (action === 3) tx.deleteNode(target.id)
        else if (action === 4)
          tx.reorderChildren(id('level_a'), [...tx.children(id('level_a'))].reverse())
        else if (action === 5)
          tx.setCollection({ id: 'collection_random', name: 'Random', nodeIds: [target.id] })
        else tx.updateNode(target.id, { name: `edit ${step}` })
      })
    if (step % 13 === 0) {
      const before = doc.snapshot()
      expect(() =>
        doc.transact(local, (tx) => {
          tx.reparentNode(id('level_a'), id('level_b'))
          throw new Error('abort')
        }),
      ).toThrow('abort')
      expect(doc.snapshot()).toBe(before)
    }
    checkIndexes(doc)
  }
})

test('moving a subtree and changing a level kind refresh descendants in staged reads and after rollback', () => {
  const doc = fixture()
  doc.transact(local, (tx) =>
    tx.createNodes([
      { node: node('item_child', 'item', 'item_a', { children: [] }) },
      { node: node('item_grandchild', 'item', 'item_child') },
    ]),
  )
  doc.transact(local, (tx) => {
    tx.reparentNode(id('item_a'), id('level_b'))
    expect(
      tx
        .byLevel(id('level_b'))
        .map((n) => n.id)
        .sort(),
    ).toEqual(['item_a', 'item_child', 'item_grandchild', 'level_b', 'wall_a'])
  })
  checkIndexes(doc)
  doc.history.undo()
  checkIndexes(doc)
  doc.history.redo()
  checkIndexes(doc)
  const before = doc.snapshot()
  expect(() =>
    doc.transact(local, (tx) => {
      tx.reparentNode(id('item_a'), id('level_a'))
      expect(tx.byLevel(id('level_a')).map((n) => n.id)).toContain(id('item_grandchild'))
      throw new Error('abort')
    }),
  ).toThrow('abort')
  expect(doc.snapshot()).toBe(before)
  checkIndexes(doc)
  doc.transact(local, (tx) => tx.updateNode(id('level_b'), { type: 'item' } as Partial<AnyNode>))
  expect(doc.byLevel(id('level_b'))).toEqual([])
  expect(doc.byLevel(null).map((n) => n.id)).toContain(id('item_grandchild'))
  checkIndexes(doc)
})

test('a transaction returning to its original value retains original node identities', () => {
  const doc = fixture(),
    snapshot = doc.snapshot(),
    original = doc.get(id('item_a'))
  doc.transact(local, (tx) => {
    tx.updateNode(id('item_a'), { name: 'temporary' })
    tx.updateNode(id('item_a'), { name: 'A' })
  })
  expect(doc.get(id('item_a'))).toBe(original)
  expect(doc.snapshot()).toBe(snapshot)
})

test('net-zero structural edits, create/delete and nested reorder retain exact content', () => {
  const doc = fixture(),
    before = doc.snapshot()
  const commit = doc.transact(local, (tx) => {
    tx.createNode(node('item_temporary', 'item', 'level_a'))
    tx.deleteNode(id('item_temporary'))
    tx.reparentNode(id('item_a'), id('level_b'))
    tx.reparentNode(id('item_a'), id('level_a'), 0)
  }).commit
  expect(commit).toBeNull()
  expect(doc.snapshot()).toBe(before)
  checkIndexes(doc)
})

test('failed load preserves revision, history and prior content', () => {
  const doc = fixture()
  doc.transact(local, (tx) => tx.updateNode(id('item_a'), { name: 'edited' }))
  const before = doc.snapshot(),
    revision = doc.revision()
  expect(() =>
    doc.load({ ...empty(), nodes: { item_orphan: node('item_orphan', 'item', 'item_missing') } }),
  ).toThrow('Missing node')
  expect(doc.snapshot()).toBe(before)
  expect(doc.revision()).toBe(revision)
  expect(doc.history.canUndo()).toBe(true)
  doc.history.undo()
  expect(doc.get(id('item_a'))?.name).toBe('A')
  checkIndexes(doc)
})

test('snapshot query indexes retain their boundary through edits and replay', () => {
  const doc = new SceneDocument(empty())
  doc.transact(local, (tx) => tx.createNode(node('wall_snapshot', 'wall')))
  const before = doc.snapshot().nodes
  doc.transact(local, (tx) => {
    tx.updateNode(id('wall_snapshot'), { name: 'Changed' })
    tx.createNode(node('wall_added', 'wall'))
  })
  const after = doc.snapshot().nodes
  const enumerations = doc.diagnostics.nodeEnumerations
  expect(queryNodes(before, {}).map((wall) => wall.id)).toEqual(['wall_snapshot'])
  expect(queryNodes(before, { type: 'wall' }).map((wall) => wall.id)).toEqual(['wall_snapshot'])
  expect(queryNodes(after, { type: 'wall' }).map((wall) => wall.id)).toEqual([
    'wall_snapshot',
    'wall_added',
  ])
  expect(doc.diagnostics.nodeEnumerations).toBe(enumerations)
  doc.history.undo()
  const undone = doc.snapshot().nodes
  const undoEnumerations = doc.diagnostics.nodeEnumerations
  expect(queryNodes(after, { type: 'wall' })[0]?.name).toBe('Changed')
  expect(queryNodes(undone, {})[0]?.name).toBeUndefined()
  expect(queryNodes(undone, { type: 'wall' })[0]?.name).toBeUndefined()
  expect(doc.diagnostics.nodeEnumerations).toBe(undoEnumerations)
  doc.history.redo()
  const redone = doc.snapshot().nodes
  const redoEnumerations = doc.diagnostics.nodeEnumerations
  expect(queryNodes(before, { type: 'wall' })[0]?.name).toBeUndefined()
  expect(queryNodes(redone, { type: 'wall' })[0]?.name).toBe('Changed')
  expect(doc.diagnostics.nodeEnumerations).toBe(redoEnumerations)
  doc.dispose()
})
