import { describe, expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { createTerrainField } from '../lib/terrain-field'
import { changedNodeKeys } from '../runtime/record-edits'
import { DoorNode } from '../schema/nodes/door'
import { PipeSegmentNode } from '../schema/nodes/pipe-segment'
import { WallNode } from '../schema/nodes/wall'
import type { SceneMaterial } from '../schema/scene-material'
import type { AnyNode, AnyNodeId } from '../schema/types'
import type { SceneSnapshot } from '../store/history-control'
import { RevisionConflictError, SceneDocument } from './scene-document'
import type { CommitMeta, DocumentCommit, DocumentPatch, DocumentTx } from './types'

const local: CommitMeta = { origin: 'local', history: 'record' }
const id = (value: string) => value as AnyNodeId
const node = (value: string, type = 'item', parentId: string | null = null, extra = {}): AnyNode =>
  ({ id: id(value), type, object: 'node', parentId, ...extra }) as AnyNode
const plugins = { installedPlugins: [], hasExplicitPluginInstallState: false }
const emptyParts = () => ({
  ...familyVersionFields(),
  nodes: {},
  rootNodeIds: [],
  collections: {},
  materials: {},
})
const empty = (): SceneSnapshot => ({ ...emptyParts(), ...plugins })
const changes = { nodeCreates: [], nodeDeletes: [], nodeUpdates: [], materialChanges: [] }
const patch = (extra: Partial<DocumentPatch>) => ({ ...changes, ...extra }) as DocumentPatch
const material = (name: string, extra = {}) =>
  ({ id: 'mat_a', name, material: extra }) as SceneMaterial
const rename = (nodeId: string, name: string) => (tx: DocumentTx) =>
  tx.updateNode(id(nodeId), { name })
const sortedIds = (nodes: readonly AnyNode[]) => nodes.map((n) => n.id).sort()
const moveLevel = (tx: DocumentTx) => tx.reparentNode(id('level_a'), id('level_b'))
const aborting = (doc: SceneDocument, edit: (tx: DocumentTx) => void) => () =>
  doc.transact(local, (tx) => {
    edit(tx)
    throw new Error('abort')
  })
function fixture(): SceneDocument {
  const doc = new SceneDocument()
  const item = { children: [], collectionIds: [] }
  doc.transact(local, (tx) =>
    tx.createNodes([
      { node: node('level_a', 'level', null, { children: [] }) },
      { node: node('level_b', 'level', null, { children: [] }) },
      { node: node('element_a', 'item', 'level_a', { ...item, name: 'A' }) },
      { node: node('element_b', 'item', 'level_a', { ...item, name: 'B' }) },
      {
        node: WallNode.parse({
          id: 'wall_a',
          parentId: 'level_b',
          name: 'Wall',
          start: [0, 0],
          end: [4, 0],
        }),
      },
    ]),
  )
  doc.history.clear()
  return doc
}
/** Asserts `run` throws and leaves snapshot identity, revision and history untouched. */
function expectRollback(doc: SceneDocument, run: () => unknown, message?: string) {
  const before = doc.snapshot()
  const revision = doc.revision()
  const canUndo = doc.history.canUndo()
  expect(run).toThrow(message)
  expect(doc.snapshot()).toBe(before)
  expect(doc.revision()).toBe(revision)
  expect(doc.history.canUndo()).toBe(canUndo)
}
/** Commits `edit`, replays its patch/inverse on a copy, and round-trips undo/redo exactly. */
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
  test('a failed transaction rolls every document part back without a notification', () => {
    const doc = fixture()
    let notifications = 0
    doc.subscribe(() => notifications++)
    const failing = aborting(doc, (tx) => {
      tx.updateNode(id('element_a'), { name: 'changed' })
      tx.reparentNode(id('element_b'), id('level_b'))
      tx.createCollection('New', [id('element_a')])
      tx.addSceneMaterial(material('Paint'))
      tx.setInstalledPlugins(['example:one'], { explicit: true })
    })
    expectRollback(doc, failing, 'abort')
    expect(notifications).toBe(0)
    expect(sortedIds(doc.byLevel(id('level_a')))).toEqual(['element_a', 'element_b', 'level_a'])
    expect(doc.byCollection('collection_missing')).toEqual([])
  })
  test('nested transactions fold into the outer commit; a caught nested failure still aborts', () => {
    const doc = fixture()
    const commits: DocumentCommit[] = []
    doc.subscribe((commit) => commits.push(commit))
    const result = doc.transact({ ...local, label: 'outer', author: 'agent' }, (tx) => {
      tx.updateNode(id('element_a'), { name: 'first' })
      const nested = doc.transact({ origin: 'host', history: 'ignore' }, (inner) => {
        expect(inner.get(id('element_a'))?.name).toBe('first')
        inner.updateNode(id('element_b'), { name: 'second' })
        return 7
      })
      expect(nested).toEqual({ result: 7, commit: null })
      return 42
    })
    expect(result.result).toBe(42)
    expect(commits).toHaveLength(1)
    expect(commits[0]).toMatchObject({ origin: 'local', author: 'agent', label: 'outer' })
    expect([...commits[0]!.changedIds].sort()).toEqual(['element_a', 'element_b'])
    doc.history.undo()
    expect([doc.get(id('element_a'))?.name, doc.get(id('element_b'))?.name]).toEqual(['A', 'B'])
    const nestedFailure = () =>
      doc.transact(local, (tx) => {
        tx.updateNode(id('element_a'), { name: 'outside' })
        try {
          doc.transact(local, (inner) => {
            inner.deleteNode(id('element_b'))
            throw new Error('nested failure')
          })
        } catch {}
      })
    expectRollback(doc, nestedFailure, 'nested failure')
  })
  test('settlers converge before notifications and their derived writes share undo', () => {
    const doc = fixture()
    doc.registerSettler((_commit, tx) => {
      if (tx.get(id('element_b'))?.name === 'derived')
        tx.updateNode(id('wall_a'), { name: 'settled' })
    })
    doc.registerSettler((_commit, tx) => {
      if (tx.get(id('element_a'))?.name === 'edited')
        tx.updateNode(id('element_b'), { name: 'derived' })
    })
    const observed: (string | undefined)[] = []
    const off = doc.subscribe(() => observed.push(doc.get(id('wall_a'))?.name))
    const commit = doc.transact(local, rename('element_a', 'edited')).commit!
    off()
    expect(observed).toEqual(['settled'])
    expect(commit.changedIds.size).toBe(3)
    doc.history.undo()
    expect([doc.get(id('wall_a'))?.name, doc.get(id('element_b'))?.name]).toEqual(['Wall', 'B'])
  })
  test('settler failure and oscillation roll back', () => {
    for (const oscillate of [false, true]) {
      const doc = fixture()
      doc.registerSettler((_commit, tx) => {
        tx.updateNode(id('element_b'), { name: tx.get(id('element_b'))?.name === 'B' ? 'C' : 'B' })
        if (!oscillate) throw new Error('settler failed')
      })
      expectRollback(doc, () => doc.transact(local, rename('element_a', 'changed')))
    }
  })
  test('net-zero writes keep the cached snapshot, node identities, revision and history', () => {
    const doc = fixture()
    const before = doc.snapshot()
    const revision = doc.revision()
    const original = doc.get(id('element_a'))
    for (const edit of [
      rename('element_a', 'A'),
      (tx: DocumentTx) => {
        tx.updateNode(id('element_a'), { name: 'temporary' })
        tx.updateNode(id('element_a'), { name: 'A' })
      },
      (tx: DocumentTx) => {
        tx.createNode(node('item_temporary', 'item', 'level_a'))
        tx.deleteNode(id('item_temporary'))
        tx.reparentNode(id('element_a'), id('level_b'))
        tx.reparentNode(id('element_a'), id('level_a'), 0)
      },
    ])
      expect(doc.transact(local, edit).commit).toBeNull()
    expect(doc.get(id('element_a'))).toBe(original)
    expect(doc.snapshot()).toBe(before)
    expect(doc.revision()).toBe(revision)
    expect(doc.history.canUndo()).toBe(false)
    checkIndexes(doc)
  })
  test('async callbacks and escaped transaction handles cannot mutate the document', () => {
    const doc = fixture()
    let escaped!: DocumentTx
    const asyncEdit = () =>
      doc.transact(local, (tx) => {
        escaped = tx
        tx.updateNode(id('element_a'), { name: 'changed' })
        return Promise.resolve()
      })
    expectRollback(doc, asyncEdit, 'synchronous')
    expectRollback(doc, () => escaped.deleteNode(id('element_a')), 'no longer active')
  })
})

describe('exact patch and inverse replay', () => {
  const nested = node('item_new', 'item', 'level_a', { plugin: { x: [1, null] } })
  test.each<[string, (tx: DocumentTx) => void]>([
    ['create with unknown nested fields', (tx) => tx.createNode(nested, undefined, 1)],
    ['subtree delete', (tx) => tx.deleteNode(id('level_a'))],
    ['reparent', (tx) => tx.reparentNode(id('element_a'), id('level_b'), 0)],
    ['root reorder', (tx) => tx.reorderRoots([id('level_b'), id('level_a')])],
    [
      'child reorder',
      (tx) => tx.reorderChildren(id('level_a'), [id('element_b'), id('element_a')]),
    ],
    ['child to root', (tx) => tx.reparentNode(id('element_a'), null, 1)],
    ['root to child', (tx) => tx.reparentNode(id('level_a'), id('level_b'))],
    [
      'delete and recreate the same id',
      (tx) => {
        tx.deleteNode(id('element_a'))
        tx.createNode(
          node('element_a', 'wall', 'level_b', { name: 'replacement', containedIn: 'level_b' }),
        )
      },
    ],
  ])('%s', (_name, edit) => {
    const doc = fixture()
    doc.transact(local, (tx) => tx.createCollection('Items', [id('element_a'), id('element_b')]))
    exactReplay(doc, edit)
    checkIndexes(doc)
  })
  test('two independent edits in a transaction restore the absence of a new field', () => {
    const doc = fixture()
    const item = id('element_a')
    const commit = exactReplay(doc, (tx) => {
      tx.updateNode(item, { name: 'edited' })
      tx.updateNode(item, { metadata: { label: 'added' } })
    })
    expect(commit.inverse.nodeUpdates[0]?.removeFields).toContain('metadata')
    expect(doc.get(item)).toMatchObject({ name: 'edited', metadata: { label: 'added' } })
  })
  test('null persists while explicit undefined removes a field and clearing an absent field is a no-op', () => {
    const doc = fixture()
    const data = { metadata: { nullable: null }, pluginValue: null, explicitUndefined: undefined }
    const commit = exactReplay(doc, (tx) =>
      tx.updateNode(id('element_a'), data as Partial<AnyNode>, ['name']),
    )
    const update = commit.patch.nodeUpdates.find((change) => change.id === 'element_a')!
    expect(update.removeFields).toContain('name')
    expect(Object.hasOwn(update.data, 'pluginValue')).toBe(true)
    expect(Object.hasOwn(update.data, 'explicitUndefined')).toBe(false)
    expect(doc.get(id('element_a'))).not.toHaveProperty('explicitUndefined')
    expect(
      doc.transact(local, (tx) => tx.updateNode(id('element_a'), { name: undefined })).commit,
    ).toBeNull()
    const removed = exactReplay(doc, (tx) =>
      tx.updateNode(id('element_a'), { metadata: undefined }),
    )
    expect(removed.patch.nodeUpdates[0]?.removeFields).toContain('metadata')
    expect(removed.inverse.nodeUpdates[0]?.data.metadata).toEqual({ nullable: null })
    expect(doc.get(id('element_a'))).not.toHaveProperty('name')
    expect(doc.get(id('element_a'))).toHaveProperty('pluginValue', null)
  })
  test('collections, materials, plugin install state, childOrders and legacy plugin changes', () => {
    const doc = fixture()
    const before = doc.snapshot()
    exactReplay(doc, (tx) => {
      tx.setCollection({ id: 'collection_a', name: 'Objects', nodeIds: [id('element_a')] })
      tx.addSceneMaterial(material('Paint', { color: '#abcdef' }))
      tx.setInstalledPlugins(['example:one', 'example:two'], { explicit: true })
    })
    exactReplay(doc, (tx) => {
      tx.updateCollection('collection_a', { name: 'Renamed', nodeIds: [id('element_b')] })
      tx.updateSceneMaterial('mat_a', { name: 'New paint' })
      tx.setInstalledPlugins([], { explicit: false })
    })
    exactReplay(doc, (tx) => {
      tx.deleteCollection('collection_a')
      tx.removeSceneMaterial('mat_a')
    })
    const childOrders = [{ id: id('level_a'), children: [id('element_b'), id('element_a')] }]
    const pluginChanges = [{ id: 'example:one', installed: true }]
    const commit = doc.apply(patch({ childOrders, pluginChanges }), doc.revision(), local)!
    expect(doc.children(id('level_a'))).toEqual([id('element_b'), id('element_a')])
    expect(doc.installedPlugins()).toEqual(['example:one'])
    doc.apply(commit.inverse, doc.revision(), local)
    expect(doc.snapshot()).toEqual(before)
  })
})

describe('validation, ownership and subscriptions', () => {
  test('stale sequence and epoch conflicts reject atomically before any writes', () => {
    const doc = fixture()
    const base = doc.revision()
    const commit = doc.transact(local, rename('element_a', 'changed')).commit!
    const writes = doc.diagnostics.nodeWrites
    for (const revision of [base, { ...doc.revision(), epoch: 'wrong' }]) {
      const stale = () => doc.apply(commit.inverse, revision, local)
      expect(stale).toThrow(RevisionConflictError)
      expectRollback(doc, stale)
      expect(doc.diagnostics.nodeWrites).toBe(writes)
    }
  })
  test('cycles, orphans, duplicate orders and invalid later patch writes reject atomically', () => {
    const doc = fixture()
    for (const edit of [
      (tx: DocumentTx) => tx.reparentNode(id('level_a'), id('element_a')),
      (tx: DocumentTx) => tx.reorderChildren(id('level_a'), [id('element_a'), id('element_a')]),
      (tx: DocumentTx) => tx.reorderRoots([id('level_a')]),
      (tx: DocumentTx) => tx.updateNode(id('element_a'), { parentId: 'missing' }),
    ])
      expectRollback(doc, () => doc.transact(local, edit))
    const nodeUpdates = [
      { id: id('element_a'), data: { name: 'changed' }, removeFields: [] },
      { id: id('item_missing'), data: {}, removeFields: [] },
    ]
    const invalid = () => doc.apply(patch({ nodeUpdates }), doc.revision(), local)
    expectRollback(doc, invalid, 'Missing node')
  })
  test('inputs and cached snapshots cannot mutate the owned document', () => {
    const doc = fixture()
    const before = doc.snapshot()
    const payload = { nested: [1, 2] }
    doc.transact(local, (tx) => tx.updateNode(id('element_a'), { metadata: payload }))
    payload.nested.push(3)
    expect(doc.get(id('element_a'))?.metadata).toEqual({ nested: [1, 2] })
    expect(() => Object.assign(doc.get(id('element_a'))!, { name: 'outside' })).toThrow()
    expect(() => doc.snapshot().rootNodeIds.push(id('element_a'))).toThrow()
    expect(before.nodes[id('element_a')]?.name).toBe('A')
    expect(doc.snapshot()).toBe(doc.snapshot())
  })
  test('canonical load skips settlers, resets epoch and history; a failed load keeps state', () => {
    let settlements = 0
    const doc = new SceneDocument()
    doc.registerSettler(() => void settlements++)
    const oldEpoch = doc.revision().epoch
    expect(doc.load(fixture().snapshot()).origin).toBe('load')
    expect(doc.revision().epoch).not.toBe(oldEpoch)
    expect(settlements).toBe(0)
    const edit = doc.transact(local, rename('element_a', 'changed')).commit!
    doc.history.undo()
    doc.history.redo()
    doc.apply(edit.inverse, doc.revision(), local)
    expect(settlements).toBe(1)
    const broken = { ...empty(), collections: null } as unknown as SceneSnapshot
    expectRollback(doc, () => doc.load(broken))
    doc.load(empty())
    expect([doc.history.canUndo(), doc.history.canRedo()]).toEqual([false, false])
    expect(doc.byKind('item')).toEqual([])
  })
  test('load validates snapshot versions and shape before resolving bindings', () => {
    const doc = fixture()
    for (const section of ['nodes', 'collections', 'materials'] as const)
      for (const value of [null, [], 'invalid']) {
        const snapshot = { ...empty(), [section]: value } as unknown as SceneSnapshot
        expectRollback(doc, () => doc.load(snapshot), `Invalid snapshot ${section}`)
      }
    const outdated = {
      ...empty(),
      familyVersions: { element: 0 },
      nodes: null,
    } as unknown as SceneSnapshot
    expectRollback(doc, () => doc.load(outdated), 'requires current family versions')
  })
  test('replay settlers derive state from a load without adding history', () => {
    const doc = new SceneDocument()
    doc.registerSettler(
      (_commit, tx) => {
        const { installedPlugins } = doc.view()
        if (!installedPlugins.includes('derived'))
          tx.setInstalledPlugins([...installedPlugins, 'derived'], { explicit: false })
      },
      { replay: true },
    )
    doc.load(fixture().snapshot())
    expect(doc.view().installedPlugins).toContain('derived')
    expect(doc.view().hasExplicitPluginInstallState).toBe(false)
    expect(doc.history.canUndo()).toBe(false)
  })
  test('subscribers receive only matching changes, including deleted nodes and old/new kinds', () => {
    const doc = fixture()
    const counts = { all: 0, a: 0, b: 0, item: 0, wall: 0 }
    const off = doc.subscribe(() => counts.all++)
    doc.subscribeNode(id('element_a'), () => counts.a++)
    doc.subscribeNode(id('element_b'), () => counts.b++)
    doc.subscribeKind('item', () => counts.item++)
    doc.subscribeKind('wall', () => counts.wall++)
    doc.transact(local, rename('element_a', 'changed'))
    expect(Object.values(counts)).toEqual([1, 1, 0, 1, 0])
    doc.transact(local, (tx) =>
      tx.updateNode(id('element_a'), { type: 'wall', containedIn: 'level_a' } as Partial<AnyNode>),
    )
    expect(Object.values(counts)).toEqual([2, 2, 0, 2, 1])
    const seen: (AnyNode | undefined)[] = []
    doc.subscribeNode(id('element_a'), (next) => void seen.push(next))
    off()
    doc.transact(local, (tx) => tx.deleteNode(id('element_a')))
    expect(seen).toEqual([undefined])
    expect(counts.all).toBe(2)
  })
})
function checkIndexes(doc: SceneDocument): void {
  const snapshot = doc.snapshot()
  const nodes = Object.values(snapshot.nodes)
  const levelOf = (n: AnyNode): AnyNodeId | null => {
    let current: AnyNode | undefined = n
    while (current && current.type !== 'level')
      current = snapshot.nodes[current.parentId as AnyNodeId]
    return current?.id ?? null
  }
  const where = (keep: (n: AnyNode) => boolean) => sortedIds(nodes.filter(keep))
  for (const kind of ['item', 'wall', 'level'])
    expect(sortedIds(doc.byKind(kind))).toEqual(where((n) => n.type === kind))
  for (const parent of [null, ...nodes.map((n) => n.id)]) {
    expect(sortedIds(doc.byParent(parent))).toEqual(where((n) => n.parentId === parent))
    expect(sortedIds(doc.byLevel(parent))).toEqual(where((n) => levelOf(n) === parent))
    expect(sortedIds(doc.query({ parentId: parent, type: ['item', 'wall'] }))).toEqual(
      where((n) => n.parentId === parent && n.type !== 'level'),
    )
  }
  for (const collection of Object.values(snapshot.collections))
    expect(sortedIds(doc.byCollection(collection.id))).toEqual([...collection.nodeIds].sort())
  expect(doc.roots().slice().sort()).toEqual(where((n) => n.parentId === null))
}

describe('indexes', () => {
  test('match a full reference scan through deterministic random edits, rollbacks and undo', () => {
    const doc = fixture()
    let seed = 12345
    const random = (count: number) => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0
      return seed % count
    }
    const level = () => id(random(2) ? 'level_a' : 'level_b')
    for (let step = 0; step < 300; step++) {
      const items = doc.query({ type: ['item', 'wall'] })
      const target = items[random(items.length)]
      const action = random(9)
      if (action === 7 && doc.history.canUndo()) doc.history.undo()
      else if (action === 8 && doc.history.canRedo()) doc.history.redo()
      else
        doc.transact(local, (tx) => {
          if (!target || action === 0)
            tx.createNode(node(`element_random${step}`, 'item', level(), { children: [] }))
          else if (action === 1)
            tx.updateNode(
              target.id,
              target.type === 'item'
                ? ({ type: 'wall', containedIn: target.parentId } as never)
                : ({ type: 'item' } as never),
            )
          else if (action === 2) {
            const parent = level()
            tx.reparentNode(target.id, parent)
            if (target.type === 'wall') tx.updateNode(target.id, { containedIn: parent })
          } else if (action === 3) tx.deleteNode(target.id)
          else if (action === 4)
            tx.reorderChildren(id('level_a'), [...tx.children(id('level_a'))].reverse())
          else if (action === 5)
            tx.setCollection({ id: 'collection_random', name: 'Random', nodeIds: [target.id] })
          else tx.updateNode(target.id, { name: `edit ${step}` })
        })
      if (step % 13 === 0) expectRollback(doc, aborting(doc, moveLevel), 'abort')
      checkIndexes(doc)
    }
  })
  test('subtree moves and level kind changes refresh descendants in staged reads and rollback', () => {
    const doc = fixture()
    doc.transact(local, (tx) =>
      tx.createNodes([
        { node: node('element_child', 'item', 'element_a', { children: [] }) },
        { node: node('element_grandchild', 'item', 'element_child') },
      ]),
    )
    doc.transact(local, (tx) => {
      tx.reparentNode(id('element_a'), id('level_b'))
      const moved = ['element_a', 'element_child', 'element_grandchild', 'level_b', 'wall_a']
      expect(sortedIds(tx.byLevel(id('level_b')))).toEqual(moved)
    })
    for (const step of [() => {}, () => doc.history.undo(), () => doc.history.redo()]) {
      step()
      checkIndexes(doc)
    }
    const staged = aborting(doc, (tx) => {
      tx.reparentNode(id('element_a'), id('level_a'))
      expect(tx.byLevel(id('level_a')).map((n) => n.id)).toContain(id('element_grandchild'))
    })
    expectRollback(doc, staged, 'abort')
    checkIndexes(doc)
    doc.transact(local, (tx) => {
      tx.reparentNode(id('wall_a'), id('level_a'))
      tx.updateNode(id('level_b'), { type: 'item' } as Partial<AnyNode>)
    })
    expect(doc.byLevel(id('level_b'))).toEqual([])
    expect(doc.byLevel(null).map((n) => n.id)).toContain(id('element_grandchild'))
    checkIndexes(doc)
  })
})

test('value edits reuse history index priorities and preserve retained queries across undo', () => {
  const doc = fixture()
  const before = doc.retainedView().nodes
  const random = spyOn(Math, 'random')
  try {
    doc.transact(local, rename('element_a', 'Changed'))
    const after = doc.retainedView().nodes
    expect([...changedNodeKeys(before, after)]).toEqual(['element_a'])
    expect(before[id('element_a')]!.name).toBe('A')
    expect(after[id('element_a')]!.name).toBe('Changed')
    doc.history.undo()
    expect(doc.get(id('element_a'))!.name).toBe('A')
    expect(random).not.toHaveBeenCalled()
    doc.transact(local, (tx) => tx.reparentNode(id('element_a'), id('level_b')))
    expect(doc.children(id('level_a'))).toEqual([id('element_b')])
    expect(doc.children(id('level_b'))).toEqual([id('wall_a'), id('element_a')])
    expect(before[id('element_a')]!.parentId).toBe('level_a')
    expect(random).toHaveBeenCalled()
  } finally {
    random.mockRestore()
  }
})

for (const publication of ['edit', 'load', 'loadChunked'] as const)
  test(`document ${publication} notifications reject writes until replay settlers run`, async () => {
    const doc = fixture()
    const snapshot = doc.snapshot()
    const loaded = {
      ...snapshot,
      nodes: { ...snapshot.nodes, element_a: { ...snapshot.nodes.element_a!, name: 'Loaded' } },
    }
    const rejected: string[] = []
    const committed: string[] = []
    let attempting = false
    const attempt = () => {
      if (attempting) return
      attempting = true
      try {
        doc.transact(local, rename('element_a', 'Reentrant'))
      } catch (error) {
        rejected.push((error as Error).message)
      } finally {
        attempting = false
      }
    }
    const stops = [
      doc.subscribe((commit) => {
        committed.push(commit.kind)
        attempt()
      }),
      doc.subscribeNode(id('element_a'), attempt),
      doc.subscribeKind('item', attempt),
    ]
    if (publication === 'edit') doc.transact(local, rename('element_a', 'Edited'))
    else if (publication === 'load') doc.load(loaded)
    else await doc.loadChunked(loaded)
    for (const stop of stops) stop()
    expect(rejected).toEqual(Array(3).fill('Cannot write during document notification'))
    expect(committed).toEqual([publication === 'edit' ? 'edit' : 'load'])
    expect(doc.get(id('element_a'))?.name).toBe(publication === 'edit' ? 'Edited' : 'Loaded')
    doc.transact(local, rename('element_a', 'After notification'))
    expect(doc.get(id('element_a'))?.name).toBe('After notification')
  })

test('port halves reject malformed own endpoints with exact transaction rollback', () => {
  const pipe = PipeSegmentNode.parse({
    id: 'pipe-segment_boundary',
    path: [
      [0, 0, 0],
      [1, 0, 0],
    ],
  })
  const doc = new SceneDocument()
  doc.transact(local, (tx) => tx.createNodes([{ node: pipe }]))
  doc.history.clear()
  for (const link of [
    {
      port: 'unknown',
      target: 'pipe-segment_missing',
      targetPort: 'start',
      mode: 'linked' as const,
    },
    { port: 'start', target: pipe.id, targetPort: 'end', mode: 'linked' as const },
  ])
    expectRollback(
      doc,
      () => doc.transact(local, (tx) => tx.updateNode(pipe.id, { links: [link] })),
      'Invalid port link',
    )
  // A well-formed lone half is valid and inert, including a missing neighbour.
  exactReplay(doc, (tx) =>
    tx.updateNode(pipe.id, {
      links: [{ port: 'start', target: 'pipe-segment_missing', targetPort: 'end', mode: 'linked' }],
    }),
  )
})

test('previews expire only after a successful edit to a drawn or read node', () => {
  const doc = fixture()
  doc.transient.publish('join', {
    overrides: { wall_a: { name: 'preview' } },
    inputIds: ['element_b'],
  })
  doc.transient.publish('other', { overrides: { element_a: { name: 'preview' } } })
  expect(aborting(doc, rename('element_b', 'aborted'))).toThrow()
  expect(doc.transient.read('join')).toBeDefined()
  doc.transact(local, rename('element_b', 'changed'))
  expect(doc.transient.read('join')).toBeUndefined()
  expect(doc.transient.read('other')).toBeDefined()
  doc.transact(local, rename('element_a', 'changed'))
  expect(doc.transient.read('other')).toBeUndefined()
})

test('a proposal stands while only what it does not read changes, and goes with what it does', () => {
  const doc = fixture()
  const propose = () =>
    doc.transient.publish('hand', {
      overrides: { element_a: { parentId: 'level_a' } },
      inputIds: ['level_a'],
      inputFields: { element_a: ['parentId', 'position'] },
    })
  const stands = (edit: (tx: DocumentTx) => void) => {
    propose()
    doc.transact(local, edit)
    return !!doc.transient.read('hand')
  }
  expect(stands(rename('element_a', 'renamed'))).toBe(true)
  // One more on the same storey: its child list follows from its children.
  expect(
    stands((tx) => tx.createNode({ ...node('item_new'), parentId: 'level_a' } as AnyNode)),
  ).toBe(true)
  expect(
    stands((tx) => tx.updateNode('element_a' as AnyNodeId, { position: [3, 0, 0] } as never)),
  ).toBe(false)
  expect(stands(rename('level_a', 'renamed'))).toBe(false)
  expect(stands((tx) => tx.deleteNode('element_a' as AnyNodeId))).toBe(false)
})

test('one owner gives a node both its parent and its pose, and none hangs a node from itself', () => {
  const doc = fixture()
  const at = (x: number) => ({ position: [x, 0, 0], rotation: 0 }) as never
  doc.transient.publish('hand', {
    overrides: { element_a: { parentId: 'element_b' } },
    transforms: { element_a: at(1) },
  })
  doc.transient.publish('other', {
    overrides: { element_a: { name: 'painted' } },
    transforms: { element_a: at(9), wall_a: at(2) },
  })
  expect(doc.transient.shown().overrides!.element_a).toEqual({
    name: 'painted',
    parentId: 'element_b',
  })
  expect(doc.transient.shown().transforms).toEqual({ element_a: at(1), wall_a: at(2) })
  doc.transient.publish('hand', {
    overrides: { element_a: { parentId: 'element_b' }, element_b: { parentId: 'element_a' } },
    transforms: { element_a: at(1) },
  })
  const parents = Object.values(doc.transient.shown().overrides!).map(({ parentId }) => parentId)
  expect(parents.filter(Boolean).length).toBeLessThan(2)
})

test('a preview that repeats is told once, unless another owner came over it', () => {
  const doc = fixture()
  let told = 0
  doc.transient.subscribe(() => told++)
  const drag = (x: number) =>
    doc.transient.publish('drag', { overrides: { wall_a: { start: [x, 0] } } }, { transfer: true })
  for (let move = 0; move < 100; move++) drag(Math.floor(move / 25))
  expect(told).toBe(4)
  doc.transient.publish('other', { overrides: { wall_a: { start: [9, 9] } } })
  drag(3)
  expect(told).toBe(6)
  expect([...doc.transient.entries()].at(-1)?.[0]).toBe('drag')
  doc.transient.clear('drag')
  drag(3)
  expect(told).toBe(8)
})

test('terrain written in place is told at every dab', () => {
  const doc = fixture()
  const field = createTerrainField({ cols: 3, rows: 3, spacing: 1 })
  const stroke = { snapshot: field, field, lastPatch: null }
  let told = 0
  doc.transient.subscribe(() => told++)
  for (let dab = 0; dab < 3; dab++)
    doc.transient.publish('brush', { terrain: { wall_a: stroke } }, { transfer: true })
  expect(told).toBe(3)
})

test('an override can precede its target, while reads and draft collisions expire on creation', () => {
  const doc = fixture()
  const item = node('item_new')
  doc.transient.publish('preview', { overrides: { [item.id]: { name: 'preview' } } })
  doc.transient.publish('reader', { inputIds: [item.id] })
  doc.transient.publish('draft', { draftNodes: [item] })
  doc.transact(local, (tx) => tx.createNode(item))
  expect(doc.transient.read('preview')?.overrides?.[item.id]).toEqual({ name: 'preview' })
  expect(doc.transient.read('reader')).toBeUndefined()
  expect(doc.transient.read('draft')).toBeUndefined()
  doc.transact(local, rename(item.id, 'edited'))
  expect(doc.transient.read('preview')).toBeUndefined()
})

test('live terrain survives persistence and loses only the deleted site’s strokes', () => {
  const doc = new SceneDocument()
  doc.transact(local, (tx) => {
    tx.createNode(node('site_a', 'site', null, { children: [] }))
    tx.createNode(node('site_b', 'site', null, { children: [] }))
  })
  const field = createTerrainField({ cols: 3, rows: 3, spacing: 1 })
  const samples = new Proxy(field.heights, {})
  const live = { ...field, heights: samples }
  const stroke = { snapshot: field, field: live, lastPatch: null }
  const remote = {
    sourceId: 'peer',
    field,
    lastPatch: { col0: 0, row0: 0, cols: 1, rows: 1, heights: new Int16Array([1]) },
  }
  doc.transient.publish(
    'brush',
    {
      terrain: { site_a: stroke, site_b: stroke },
      remoteTerrain: { site_a: remote, site_b: remote },
    },
    { transfer: true },
  )
  doc.transact(local, rename('site_a', 'Saved'))
  expect(doc.transient.read('brush')?.terrain?.site_a?.field.heights).toBe(samples)
  doc.transact(local, (tx) => tx.deleteNode(id('site_a')))
  expect(Object.keys(doc.transient.read('brush')!.terrain!)).toEqual(['site_b'])
  expect(Object.keys(doc.transient.read('brush')!.remoteTerrain!)).toEqual(['site_b'])
  doc.transact(local, (tx) => tx.deleteNode(id('site_b')))
  expect(doc.transient.read('brush')).toBeUndefined()
})

test('replaying a sibling reorder leaves a child since moved by a peer in its new parent', () => {
  const doc = fixture()
  doc.transact(local, (tx) => tx.reorderChildren(id('level_a'), [id('element_b'), id('element_a')]))
  doc.transact({ origin: 'host', history: 'ignore' }, (tx) =>
    tx.reparentNode(id('element_b'), id('level_b')),
  )
  const changed = doc.snapshot()
  doc.history.undo()
  expect(doc.snapshot()).toEqual(changed)
  doc.history.redo()
  expect(doc.snapshot()).toEqual(changed)
})

test('replaying a rebuilt container keeps the new order of its surviving children', () => {
  const doc = fixture()
  const parent = id('level_a')
  const a = id('element_a')
  const b = id('element_b')
  const c = id('element_c')
  doc.transact(local, (tx) => tx.createNode(node(c, 'item', parent)))
  exactReplay(doc, (tx) => {
    for (const child of [a, b, c]) tx.reparentNode(child, id('level_b'))
    for (const child of [c, b, a]) tx.reparentNode(child, parent)
  })
  expect(doc.children(parent)).toEqual([c, b, a])
})

test('undo restores a surveyed cut that already overran its original wall', () => {
  const original = fixture().snapshot()
  const wall = original.nodes.wall_a!
  const door = DoorNode.parse({
    id: 'door_retained',
    parentId: wall.id,
    wallId: wall.id,
    containedIn: wall.parentId,
    hostedBy: { hostId: wall.id, surfaceId: 'a', cutMode: 'through' },
    position: [0.1, 1, 0],
    width: 1,
  })
  const doc = new SceneDocument({
    ...original,
    nodes: {
      ...original.nodes,
      [wall.id]: { ...wall, children: [door.id] } as AnyNode,
      [door.id]: door,
    },
  })
  const before = doc.snapshot()
  doc.transact(local, (tx) => tx.deleteNode(wall.id))
  doc.history.undo()
  expect(doc.snapshot()).toEqual(before)
  expect(() => doc.transact(local, (tx) => tx.updateNode(door.id, { width: 1.2 }))).toThrow(
    'exceeds wall',
  )
  doc.history.redo()
  expect(doc.get(door.id)).toBeUndefined()
})
