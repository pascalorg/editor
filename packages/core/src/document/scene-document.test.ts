import { describe, expect, spyOn, test } from 'bun:test'
import { familyVersionFields } from '../ingress/family-versions'
import { changedNodeKeys } from '../runtime/record-edits'
import { PipeSegmentNode } from '../schema/nodes/pipe-segment'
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
      { node: node('item_a', 'item', 'level_a', { ...item, name: 'A' }) },
      { node: node('item_b', 'item', 'level_a', { ...item, name: 'B' }) },
      { node: node('wall_a', 'wall', 'level_b', { name: 'Wall', children: [] }) },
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
      tx.updateNode(id('item_a'), { name: 'changed' })
      tx.reparentNode(id('item_b'), id('level_b'))
      tx.createCollection('New', [id('item_a')])
      tx.addSceneMaterial(material('Paint'))
      tx.setInstalledPlugins(['example:one'], { explicit: true })
    })
    expectRollback(doc, failing, 'abort')
    expect(notifications).toBe(0)
    expect(sortedIds(doc.byLevel(id('level_a')))).toEqual(['item_a', 'item_b', 'level_a'])
    expect(doc.byCollection('collection_missing')).toEqual([])
  })
  test('nested transactions fold into the outer commit; a caught nested failure still aborts', () => {
    const doc = fixture()
    const commits: DocumentCommit[] = []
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
    expect([doc.get(id('item_a'))?.name, doc.get(id('item_b'))?.name]).toEqual(['A', 'B'])
    const nestedFailure = () =>
      doc.transact(local, (tx) => {
        tx.updateNode(id('item_a'), { name: 'outside' })
        try {
          doc.transact(local, (inner) => {
            inner.deleteNode(id('item_b'))
            throw new Error('nested failure')
          })
        } catch {}
      })
    expectRollback(doc, nestedFailure, 'nested failure')
  })
  test('settlers converge before notifications and their derived writes share undo', () => {
    const doc = fixture()
    doc.registerSettler((_commit, tx) => {
      if (tx.get(id('item_b'))?.name === 'derived') tx.updateNode(id('wall_a'), { name: 'settled' })
    })
    doc.registerSettler((_commit, tx) => {
      if (tx.get(id('item_a'))?.name === 'edited') tx.updateNode(id('item_b'), { name: 'derived' })
    })
    const observed: (string | undefined)[] = []
    const off = doc.subscribe(() => observed.push(doc.get(id('wall_a'))?.name))
    const commit = doc.transact(local, rename('item_a', 'edited')).commit!
    off()
    expect(observed).toEqual(['settled'])
    expect(commit.changedIds.size).toBe(3)
    doc.history.undo()
    expect([doc.get(id('wall_a'))?.name, doc.get(id('item_b'))?.name]).toEqual(['Wall', 'B'])
  })
  test('settler failure and oscillation roll back', () => {
    for (const oscillate of [false, true]) {
      const doc = fixture()
      doc.registerSettler((_commit, tx) => {
        tx.updateNode(id('item_b'), { name: tx.get(id('item_b'))?.name === 'B' ? 'C' : 'B' })
        if (!oscillate) throw new Error('settler failed')
      })
      expectRollback(doc, () => doc.transact(local, rename('item_a', 'changed')))
    }
  })
  test('net-zero writes keep the cached snapshot, node identities, revision and history', () => {
    const doc = fixture()
    const before = doc.snapshot()
    const revision = doc.revision()
    const original = doc.get(id('item_a'))
    for (const edit of [
      rename('item_a', 'A'),
      (tx: DocumentTx) => {
        tx.updateNode(id('item_a'), { name: 'temporary' })
        tx.updateNode(id('item_a'), { name: 'A' })
      },
      (tx: DocumentTx) => {
        tx.createNode(node('item_temporary', 'item', 'level_a'))
        tx.deleteNode(id('item_temporary'))
        tx.reparentNode(id('item_a'), id('level_b'))
        tx.reparentNode(id('item_a'), id('level_a'), 0)
      },
    ])
      expect(doc.transact(local, edit).commit).toBeNull()
    expect(doc.get(id('item_a'))).toBe(original)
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
        tx.updateNode(id('item_a'), { name: 'changed' })
        return Promise.resolve()
      })
    expectRollback(doc, asyncEdit, 'synchronous')
    expectRollback(doc, () => escaped.deleteNode(id('item_a')), 'no longer active')
  })
})

describe('exact patch and inverse replay', () => {
  const nested = node('item_new', 'item', 'level_a', { plugin: { x: [1, null] } })
  test.each<[string, (tx: DocumentTx) => void]>([
    ['create with unknown nested fields', (tx) => tx.createNode(nested, undefined, 1)],
    ['subtree delete', (tx) => tx.deleteNode(id('level_a'))],
    ['reparent', (tx) => tx.reparentNode(id('item_a'), id('level_b'), 0)],
    ['root reorder', (tx) => tx.reorderRoots([id('level_b'), id('level_a')])],
    ['child reorder', (tx) => tx.reorderChildren(id('level_a'), [id('item_b'), id('item_a')])],
    ['child to root', (tx) => tx.reparentNode(id('item_a'), null, 1)],
    ['root to child', (tx) => tx.reparentNode(id('level_a'), id('level_b'))],
    [
      'delete and recreate the same id',
      (tx) => {
        tx.deleteNode(id('item_a'))
        tx.createNode(node('item_a', 'wall', 'level_b', { name: 'replacement' }))
      },
    ],
  ])('%s', (_name, edit) => {
    const doc = fixture()
    doc.transact(local, (tx) => tx.createCollection('Items', [id('item_a'), id('item_b')]))
    exactReplay(doc, edit)
    checkIndexes(doc)
  })
  test('update and removal distinguish null, absence and explicit undefined', () => {
    const doc = fixture()
    const data = { metadata: { nullable: null }, pluginValue: null, explicitUndefined: undefined }
    const commit = exactReplay(doc, (tx) =>
      tx.updateNode(id('item_a'), data as Partial<AnyNode>, ['name']),
    )
    const update = commit.patch.nodeUpdates.find((change) => change.id === 'item_a')!
    expect(update.removeFields).toContain('name')
    expect(Object.hasOwn(update.data, 'pluginValue')).toBe(true)
    expect(Object.hasOwn(update.data, 'explicitUndefined')).toBe(true)
    expect(doc.get(id('item_a'))).not.toHaveProperty('name')
    expect(doc.get(id('item_a'))).toHaveProperty('pluginValue', null)
  })
  test('collections, materials, plugin install state, childOrders and legacy plugin changes', () => {
    const doc = fixture()
    const before = doc.snapshot()
    exactReplay(doc, (tx) => {
      tx.setCollection({ id: 'collection_a', name: 'Objects', nodeIds: [id('item_a')] })
      tx.addSceneMaterial(material('Paint', { color: '#abcdef' }))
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
    const childOrders = [{ id: id('level_a'), children: [id('item_b'), id('item_a')] }]
    const pluginChanges = [{ id: 'example:one', installed: true }]
    const commit = doc.apply(patch({ childOrders, pluginChanges }), doc.revision(), local)!
    expect(doc.children(id('level_a'))).toEqual([id('item_b'), id('item_a')])
    expect(doc.installedPlugins()).toEqual(['example:one'])
    doc.apply(commit.inverse, doc.revision(), local)
    expect(doc.snapshot()).toEqual(before)
  })
})

describe('validation, ownership and subscriptions', () => {
  test('stale sequence and epoch conflicts reject atomically before any writes', () => {
    const doc = fixture()
    const base = doc.revision()
    const commit = doc.transact(local, rename('item_a', 'changed')).commit!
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
      (tx: DocumentTx) => tx.reparentNode(id('level_a'), id('item_a')),
      (tx: DocumentTx) => tx.reorderChildren(id('level_a'), [id('item_a'), id('item_a')]),
      (tx: DocumentTx) => tx.reorderRoots([id('level_a')]),
      (tx: DocumentTx) => tx.updateNode(id('item_a'), { parentId: 'missing' }),
    ])
      expectRollback(doc, () => doc.transact(local, edit))
    const nodeUpdates = [
      { id: id('item_a'), data: { name: 'changed' }, removeFields: [] },
      { id: id('item_missing'), data: {}, removeFields: [] },
    ]
    const invalid = () => doc.apply(patch({ nodeUpdates }), doc.revision(), local)
    expectRollback(doc, invalid, 'Missing node')
  })
  test('inputs and cached snapshots cannot mutate the owned document', () => {
    const doc = fixture()
    const before = doc.snapshot()
    const payload = { nested: [1, 2] }
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { metadata: payload }))
    payload.nested.push(3)
    expect(doc.get(id('item_a'))?.metadata).toEqual({ nested: [1, 2] })
    expect(() => Object.assign(doc.get(id('item_a'))!, { name: 'outside' })).toThrow()
    expect(() => doc.snapshot().rootNodeIds.push(id('item_a'))).toThrow()
    expect(before.nodes[id('item_a')]?.name).toBe('A')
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
    const edit = doc.transact(local, rename('item_a', 'changed')).commit!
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
    doc.subscribeNode(id('item_a'), () => counts.a++)
    doc.subscribeNode(id('item_b'), () => counts.b++)
    doc.subscribeKind('item', () => counts.item++)
    doc.subscribeKind('wall', () => counts.wall++)
    doc.transact(local, rename('item_a', 'changed'))
    expect(Object.values(counts)).toEqual([1, 1, 0, 1, 0])
    doc.transact(local, (tx) => tx.updateNode(id('item_a'), { type: 'wall' } as Partial<AnyNode>))
    expect(Object.values(counts)).toEqual([2, 2, 0, 2, 1])
    const seen: (AnyNode | undefined)[] = []
    doc.subscribeNode(id('item_a'), (next) => void seen.push(next))
    off()
    doc.transact(local, (tx) => tx.deleteNode(id('item_a')))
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
            tx.createNode(node(`item_random${step}`, 'item', level(), { children: [] }))
          else if (action === 1)
            tx.updateNode(target.id, { type: target.type === 'item' ? 'wall' : 'item' } as never)
          else if (action === 2) tx.reparentNode(target.id, level())
          else if (action === 3) tx.deleteNode(target.id)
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
        { node: node('item_child', 'item', 'item_a', { children: [] }) },
        { node: node('item_grandchild', 'item', 'item_child') },
      ]),
    )
    doc.transact(local, (tx) => {
      tx.reparentNode(id('item_a'), id('level_b'))
      const moved = ['item_a', 'item_child', 'item_grandchild', 'level_b', 'wall_a']
      expect(sortedIds(tx.byLevel(id('level_b')))).toEqual(moved)
    })
    for (const step of [() => {}, () => doc.history.undo(), () => doc.history.redo()]) {
      step()
      checkIndexes(doc)
    }
    const staged = aborting(doc, (tx) => {
      tx.reparentNode(id('item_a'), id('level_a'))
      expect(tx.byLevel(id('level_a')).map((n) => n.id)).toContain(id('item_grandchild'))
    })
    expectRollback(doc, staged, 'abort')
    checkIndexes(doc)
    doc.transact(local, (tx) => tx.updateNode(id('level_b'), { type: 'item' } as Partial<AnyNode>))
    expect(doc.byLevel(id('level_b'))).toEqual([])
    expect(doc.byLevel(null).map((n) => n.id)).toContain(id('item_grandchild'))
    checkIndexes(doc)
  })
})

test('value edits reuse history index priorities and preserve retained queries across undo', () => {
  const doc = fixture()
  const before = doc.retainedView().nodes
  const random = spyOn(Math, 'random')
  try {
    doc.transact(local, rename('item_a', 'Changed'))
    const after = doc.retainedView().nodes
    expect([...changedNodeKeys(before, after)]).toEqual(['item_a'])
    expect(before[id('item_a')]!.name).toBe('A')
    expect(after[id('item_a')]!.name).toBe('Changed')
    doc.history.undo()
    expect(doc.get(id('item_a'))!.name).toBe('A')
    expect(random).not.toHaveBeenCalled()
    doc.transact(local, (tx) => tx.reparentNode(id('item_a'), id('level_b')))
    expect(doc.children(id('level_a'))).toEqual([id('item_b')])
    expect(doc.children(id('level_b'))).toEqual([id('wall_a'), id('item_a')])
    expect(before[id('item_a')]!.parentId).toBe('level_a')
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
      nodes: { ...snapshot.nodes, item_a: { ...snapshot.nodes.item_a!, name: 'Loaded' } },
    }
    const rejected: string[] = []
    const committed: string[] = []
    let attempting = false
    const attempt = () => {
      if (attempting) return
      attempting = true
      try {
        doc.transact(local, rename('item_a', 'Reentrant'))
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
      doc.subscribeNode(id('item_a'), attempt),
      doc.subscribeKind('item', attempt),
    ]
    if (publication === 'edit') doc.transact(local, rename('item_a', 'Edited'))
    else if (publication === 'load') doc.load(loaded)
    else await doc.loadChunked(loaded)
    for (const stop of stops) stop()
    expect(rejected).toEqual(Array(3).fill('Cannot write during document notification'))
    expect(committed).toEqual([publication === 'edit' ? 'edit' : 'load'])
    expect(doc.get(id('item_a'))?.name).toBe(publication === 'edit' ? 'Edited' : 'Loaded')
    doc.transact(local, rename('item_a', 'After notification'))
    expect(doc.get(id('item_a'))?.name).toBe('After notification')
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
